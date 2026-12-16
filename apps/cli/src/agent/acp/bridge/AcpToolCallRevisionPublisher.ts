import type { ACPProvider } from '@/api/session/sessionMessageTypes';

import type { AcpSendFn } from './acpSessionForwarding';
import {
  createToolCallTranscriptIdentity,
  type ToolCallTranscriptNamespace,
} from './toolCallTranscriptIdentity';

export type AcpToolCallRevisionPublisher = Readonly<{
  publishCall(params: Readonly<{
    callId: string;
    toolName: string;
    input: unknown;
    revision?: number;
    sidechainId?: string;
  }>): boolean;
  publishResult(params: Readonly<{
    callId: string;
    toolName: string;
    input?: unknown;
    output: unknown;
    isError?: boolean;
    sidechainId?: string;
    meta?: Record<string, unknown>;
  }>): boolean;
  dispose(): void;
  readonly activeSize: number;
  readonly finalizedSize: number;
}>;

const DEFAULT_ACP_TOOL_PAYLOAD_MAX_BYTES = 24 * 1024;
const MAX_COMPACT_OBJECT_KEY_CHARS = 256;
const PRESERVED_TOOL_PAYLOAD_KEYS = new Set([
  '_acp',
  '_stream',
  '_terminal',
  'isError',
  'status',
  'exitCode',
  'exit_code',
  'signal',
  'error',
  'ok',
  'success',
  'applied',
  'kind',
  'type',
  'id',
  'callId',
  'name',
]);
const SCALAR_PRESERVED_TOOL_PAYLOAD_KEYS = [
  '_stream',
  '_terminal',
  'isError',
  'status',
  'exitCode',
  'exit_code',
  'signal',
  'ok',
  'success',
  'applied',
  'kind',
  'type',
] as const;

export function resolveAcpToolPayloadMaxBytesFromEnv(
  env: Record<string, string | undefined> = process.env,
): number {
  const primary = (env.HAPPIER_ACP_TOOL_PAYLOAD_MAX_BYTES ?? '').trim();
  const raw = primary || (env.HAPPY_ACP_TOOL_PAYLOAD_MAX_BYTES ?? '').trim();
  if (!raw) return DEFAULT_ACP_TOOL_PAYLOAD_MAX_BYTES;
  if (!/^\d+$/.test(raw)) return DEFAULT_ACP_TOOL_PAYLOAD_MAX_BYTES;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return DEFAULT_ACP_TOOL_PAYLOAD_MAX_BYTES;
  return parsed;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

function sliceHeadSafe(value: string, length: number): string {
  if (length <= 0) return '';
  if (length >= value.length) return value;
  const end = isHighSurrogate(value.charCodeAt(length - 1)) ? length - 1 : length;
  return value.slice(0, Math.max(0, end));
}

function sliceTailSafe(value: string, length: number): string {
  if (length <= 0) return '';
  if (length >= value.length) return value;
  const start = value.length - length;
  const adjustedStart = isLowSurrogate(value.charCodeAt(start)) ? start + 1 : start;
  return value.slice(Math.min(value.length, adjustedStart));
}

function truncateStringHeadTail(value: string, maxChars: number): string {
  const cap = Math.max(0, Math.trunc(maxChars));
  if (value.length <= cap) return value;
  const markerTemplate = (omitted: number) => `\n... [truncated ${omitted} chars] ...\n`;
  const estimatedMarkerLen = markerTemplate(value.length).length;
  if (cap <= estimatedMarkerLen + 8) {
    return sliceHeadSafe(value, cap);
  }
  const available = cap - estimatedMarkerLen;
  const headChars = Math.max(1, Math.floor(available * 0.6));
  const tailChars = Math.max(0, available - headChars);
  const head = sliceHeadSafe(value, headChars);
  const tail = sliceTailSafe(value, tailChars);
  const omitted = value.length - head.length - tail.length;
  if (omitted <= 0) return value;
  return `${head}${markerTemplate(omitted)}${tail}`;
}

function measureSerializedUtf8Bytes(value: unknown): number | null {
  try {
    const serialized = JSON.stringify(value);
    return Buffer.byteLength(serialized ?? 'null', 'utf8');
  } catch {
    return null;
  }
}

function compactPayloadValue(
  value: unknown,
  limits: Readonly<{ maxStringChars: number; maxArrayItems: number; maxObjectKeys: number; maxDepth: number }>,
  depth: number,
): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    const effectiveChars = depth >= limits.maxDepth
      ? Math.min(limits.maxStringChars, 128)
      : limits.maxStringChars;
    return truncateStringHeadTail(value, effectiveChars);
  }
  if (typeof value !== 'object') return value;
  if (depth >= limits.maxDepth) return '[truncated]';
  if (Array.isArray(value)) {
    const out = value
      .slice(0, limits.maxArrayItems)
      .map((item) => compactPayloadValue(item, limits, depth + 1));
    if (value.length > limits.maxArrayItems) {
      out.push(`[+${value.length - limits.maxArrayItems} more items]`);
    }
    return out;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out = Object.create(null) as Record<string, unknown>;
  let emitted = 0;
  let skippedOversizedKeys = 0;
  for (const [key, entryValue] of entries) {
    if (key.length > MAX_COMPACT_OBJECT_KEY_CHARS) {
      skippedOversizedKeys += 1;
      continue;
    }
    if (PRESERVED_TOOL_PAYLOAD_KEYS.has(key)) {
      out[key] = compactPayloadValue(entryValue, limits, depth + 1);
      continue;
    }
    if (emitted < limits.maxObjectKeys) {
      out[key] = compactPayloadValue(entryValue, limits, depth + 1);
      emitted += 1;
    }
  }
  const nonPreservedTotal = entries.filter(
    ([key]) => key.length <= MAX_COMPACT_OBJECT_KEY_CHARS && !PRESERVED_TOOL_PAYLOAD_KEYS.has(key),
  ).length;
  const omittedKeys = Math.max(0, nonPreservedTotal - limits.maxObjectKeys) + skippedOversizedKeys;
  if (omittedKeys > 0) {
    out._truncatedKeys = omittedKeys;
  }
  return out;
}

/**
 * Bound oversized ACP tool-call inputs and tool-result outputs before encrypting
 * and storing them into SessionMessage so long-running tool-heavy sessions cannot
 * dump 50-374 KiB command outputs on every step. Payloads already within `maxBytes`
 * are returned untouched.
 */
export function compactAcpToolPayload(
  payload: unknown,
  maxBytes: number = resolveAcpToolPayloadMaxBytesFromEnv(process.env),
): unknown {
  if (
    !Number.isFinite(maxBytes)
    || maxBytes <= 0
    || payload === null
    || (typeof payload !== 'object' && typeof payload !== 'string')
  ) {
    return payload;
  }
  const budget = Math.trunc(maxBytes);
  let rawJson: string;
  try {
    rawJson = JSON.stringify(payload) ?? 'null';
  } catch {
    const fallback = Object.create(null) as Record<string, unknown>;
    fallback._truncated = true;
    return fallback;
  }
  const rawBytes = Buffer.byteLength(rawJson, 'utf8');
  if (rawBytes <= budget) return payload;

  if (typeof payload === 'string') {
    for (const ratio of [0.85, 0.5, 0.25, 0.12]) {
      const candidate = truncateStringHeadTail(payload, Math.max(8, Math.floor(budget * ratio)));
      const bytes = measureSerializedUtf8Bytes(candidate);
      if (bytes !== null && bytes <= budget) return candidate;
    }
    return sliceHeadSafe(payload, Math.max(0, Math.floor(budget / 6)));
  }

  const passes = [
    {
      maxStringChars: Math.max(64, Math.floor(budget * 0.45)),
      maxArrayItems: 64,
      maxObjectKeys: 64,
      maxDepth: 6,
    },
    {
      maxStringChars: Math.max(32, Math.floor(budget * 0.12)),
      maxArrayItems: 16,
      maxObjectKeys: 24,
      maxDepth: 4,
    },
    {
      maxStringChars: Math.max(16, Math.floor(budget * 0.04)),
      maxArrayItems: 4,
      maxObjectKeys: 8,
      maxDepth: 2,
    },
  ];
  for (const limits of passes) {
    const candidate = compactPayloadValue(payload, limits, 0);
    const candidateBytes = measureSerializedUtf8Bytes(candidate);
    if (candidateBytes !== null && candidateBytes <= budget) {
      return candidate;
    }
  }

  // Strictly enforce `budget` on the fallback object by progressively shedding
  // preview, `_acp`, and scalar hints down to a minimal guaranteed-bounded stub.
  const rec = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
  const scalarHints = Object.create(null) as Record<string, unknown>;
  if (rec) {
    for (const key of SCALAR_PRESERVED_TOOL_PAYLOAD_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
      const val = rec[key];
      if (typeof val === 'boolean' || (typeof val === 'number' && Number.isFinite(val))) {
        scalarHints[key] = val;
      } else if (typeof val === 'string') {
        scalarHints[key] = truncateStringHeadTail(val, Math.min(64, Math.max(8, Math.floor(budget / 12))));
      }
    }
    if (Object.prototype.hasOwnProperty.call(rec, 'error') && typeof rec.error === 'string') {
      scalarHints.error = truncateStringHeadTail(rec.error, Math.min(128, Math.max(8, Math.floor(budget / 8))));
    }
  }

  let compactAcp: unknown = undefined;
  if (rec && Object.prototype.hasOwnProperty.call(rec, '_acp')) {
    compactAcp = compactPayloadValue(
      rec._acp,
      {
        maxStringChars: Math.min(128, Math.max(16, Math.floor(budget / 16))),
        maxArrayItems: 4,
        maxObjectKeys: 8,
        maxDepth: 1,
      },
      0,
    );
  }

  const buildFallback = (opts: Readonly<{ includePreview: boolean; includeAcp: boolean; includeScalars: boolean; includeOriginalBytes: boolean }>) => {
    const out = Object.create(null) as Record<string, unknown>;
    if (opts.includeScalars) {
      for (const [k, v] of Object.entries(scalarHints)) out[k] = v;
    }
    if (opts.includeAcp && compactAcp !== undefined) {
      out._acp = compactAcp;
    }
    out._truncated = true;
    if (opts.includeOriginalBytes) {
      out.originalBytes = rawBytes;
    }
    if (opts.includePreview) {
      const previewChars = Math.min(512, Math.max(16, Math.floor(budget / 6)));
      out.preview = truncateStringHeadTail(rawJson, previewChars);
    }
    return out;
  };

  const candidates = [
    buildFallback({ includePreview: true, includeAcp: true, includeScalars: true, includeOriginalBytes: true }),
    buildFallback({ includePreview: false, includeAcp: true, includeScalars: true, includeOriginalBytes: true }),
    buildFallback({ includePreview: false, includeAcp: false, includeScalars: true, includeOriginalBytes: true }),
    buildFallback({ includePreview: false, includeAcp: false, includeScalars: false, includeOriginalBytes: true }),
  ];
  for (const candidate of candidates) {
    const bytes = measureSerializedUtf8Bytes(candidate);
    if (bytes !== null && bytes <= budget) {
      return candidate;
    }
  }
  const minimal = Object.create(null) as Record<string, unknown>;
  minimal._truncated = true;
  return minimal;
}

function isStreamingResult(output: unknown): boolean {
  return !!output
    && typeof output === 'object'
    && !Array.isArray(output)
    && (output as { _stream?: unknown })._stream === true;
}

export function createAcpToolCallRevisionPublisher(params: Readonly<{
  provider: ACPProvider;
  namespace: ToolCallTranscriptNamespace;
  sendAcp: AcpSendFn;
  maxFinalizedCalls?: number;
}>): AcpToolCallRevisionPublisher {
  const activeCallIds = new Map<string, number | null>();
  const finalizedCallIds = new Map<string, number | null>();
  const maxFinalizedCalls = Math.max(1, Math.trunc(params.maxFinalizedCalls ?? 1_000));
  let disposed = false;

  const rememberFinalized = (callId: string, revision: number | null): void => {
    // Updating an existing value intentionally preserves its original bounded-tombstone order.
    finalizedCallIds.set(callId, revision);
    while (finalizedCallIds.size > maxFinalizedCalls) {
      const oldest = finalizedCallIds.keys().next().value;
      if (typeof oldest !== 'string') break;
      finalizedCallIds.delete(oldest);
    }
  };

  const publishCall = (call: Readonly<{
    callId: string;
    toolName: string;
    input: unknown;
    revision?: number;
    sidechainId?: string;
  }>): boolean => {
    if (disposed) return false;
    const revision = typeof call.revision === 'number' && Number.isSafeInteger(call.revision) && call.revision > 0
      ? call.revision
      : null;
    const finalizedRevision = finalizedCallIds.get(call.callId);
    if (finalizedCallIds.has(call.callId)) {
      if (
        revision === null
        || finalizedRevision === null
        || finalizedRevision === undefined
        || revision <= finalizedRevision
      ) {
        return false;
      }
      const localId = createToolCallTranscriptIdentity({
        provider: params.provider,
        namespace: params.namespace,
        toolCallId: call.callId,
        message: 'call',
      });
      params.sendAcp(params.provider, {
        type: 'tool-call',
        callId: call.callId,
        name: call.toolName,
        input: compactAcpToolPayload(call.input),
        id: localId,
        ...(call.sidechainId ? { sidechainId: call.sidechainId } : {}),
      }, { localId });
      finalizedCallIds.set(call.callId, revision);
      return true;
    }
    const previousRevision = activeCallIds.get(call.callId);
    if (
      (typeof previousRevision === 'number' && revision === null)
      || (typeof previousRevision === 'number' && revision !== null && revision <= previousRevision)
    ) {
      return false;
    }
    const localId = createToolCallTranscriptIdentity({
      provider: params.provider,
      namespace: params.namespace,
      toolCallId: call.callId,
      message: 'call',
    });
    activeCallIds.delete(call.callId);
    activeCallIds.set(call.callId, revision);
    params.sendAcp(params.provider, {
      type: 'tool-call',
      callId: call.callId,
      name: call.toolName,
      input: compactAcpToolPayload(call.input),
      id: localId,
      ...(call.sidechainId ? { sidechainId: call.sidechainId } : {}),
    }, { localId });
    return true;
  };

  return {
    publishCall,
    publishResult(result) {
      if (disposed || finalizedCallIds.has(result.callId)) return false;
      const activeRevision = activeCallIds.get(result.callId) ?? null;
      if (!activeCallIds.has(result.callId)) {
        publishCall({
          callId: result.callId,
          toolName: result.toolName,
          input: result.input ?? {},
          ...(result.sidechainId ? { sidechainId: result.sidechainId } : {}),
        });
      }
      const localId = createToolCallTranscriptIdentity({
        provider: params.provider,
        namespace: params.namespace,
        toolCallId: result.callId,
        message: 'result',
      });
      params.sendAcp(
        params.provider,
        {
          type: 'tool-result',
          callId: result.callId,
          output: compactAcpToolPayload(result.output),
          id: localId,
          ...(result.isError !== undefined ? { isError: result.isError } : {}),
          ...(result.sidechainId ? { sidechainId: result.sidechainId } : {}),
        },
        {
          localId,
          ...(result.meta ? { meta: result.meta } : {}),
        },
      );
      if (!isStreamingResult(result.output)) {
        activeCallIds.delete(result.callId);
        rememberFinalized(result.callId, activeRevision);
      }
      return true;
    },
    dispose() {
      disposed = true;
      activeCallIds.clear();
      finalizedCallIds.clear();
    },
    get activeSize() {
      return activeCallIds.size;
    },
    get finalizedSize() {
      return finalizedCallIds.size;
    },
  };
}
