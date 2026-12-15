import type { AgentState } from '@/api/types';

function isStringKeyedRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Shallow-clone a string-keyed record into a null-prototype object.
 *
 * Null-prototype objects avoid `__proto__` mutation semantics and collisions with
 * Object.prototype keys when the record keys are not trusted.
 */
export function cloneStringKeyedRecordToNullProto<V>(value: Record<string, V> | null | undefined): Record<string, V>;
export function cloneStringKeyedRecordToNullProto<V = unknown>(value: unknown): Record<string, V> {
  const out = Object.create(null) as Record<string, V>;
  if (!isStringKeyedRecord(value)) return out;
  for (const [key, entry] of Object.entries(value)) {
    out[key] = entry as V;
  }
  return out;
}

export function clonePlainObjectToNullProto(value: unknown): Record<string, unknown> | null {
  if (!isStringKeyedRecord(value)) return null;
  const out = Object.create(null) as Record<string, unknown>;
  for (const [key, entry] of Object.entries(value)) {
    out[key] = entry;
  }
  return out;
}

export function applyAgentStateRequestPushNotifiedAt(params: {
  state: AgentState;
  permissionId: string;
  notifiedAtMs: number;
}): AgentState {
  type RequestsRecord = NonNullable<AgentState['requests']>;
  const requests = cloneStringKeyedRecordToNullProto<RequestsRecord[string]>(params.state.requests);
  const existing = requests[params.permissionId] as unknown;
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return params.state;
  const req = clonePlainObjectToNullProto(existing) ?? Object.create(null);

  const already = req['pushNotifiedAt'];
  if (typeof already === 'number' && Number.isFinite(already) && already > 0) return params.state;

  req['pushNotifiedAt'] = params.notifiedAtMs;
  requests[params.permissionId] = req as RequestsRecord[string];
  return { ...params.state, requests };
}

export const MAX_RETAINED_COMPLETED_AGENT_STATE_REQUESTS = 32;
export const MAX_RETAINED_COMPLETED_AGENT_STATE_REQUESTS_BYTES = 24 * 1024;
export const MAX_RETAINED_ALLOWLIST_COMPLETED_AGENT_STATE_REQUESTS = 500;
export const MAX_COMPLETED_AGENT_STATE_ARGUMENTS_BYTES = 4 * 1024;

const MAX_COMPLETED_ARG_STRING_CHARS = 3_072;
const MAX_COMPLETED_ARG_OBJECT_KEYS = 24;
const MAX_COMPLETED_ARG_ARRAY_ITEMS = 16;
const MAX_COMPLETED_ARG_DEPTH = 4;

function compactCompletedArgValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') {
    if (value.length <= MAX_COMPLETED_ARG_STRING_CHARS) return value;
    return `${value.slice(0, MAX_COMPLETED_ARG_STRING_CHARS)}… [truncated ${value.length - MAX_COMPLETED_ARG_STRING_CHARS} chars]`;
  }
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_COMPLETED_ARG_DEPTH) return '[truncated]';
  if (Array.isArray(value)) {
    const out = value.slice(0, MAX_COMPLETED_ARG_ARRAY_ITEMS).map((item) => compactCompletedArgValue(item, depth + 1));
    if (value.length > MAX_COMPLETED_ARG_ARRAY_ITEMS) {
      out.push(`[+${value.length - MAX_COMPLETED_ARG_ARRAY_ITEMS} more items]`);
    }
    return out;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out = Object.create(null) as Record<string, unknown>;
  const limit = Math.min(entries.length, MAX_COMPLETED_ARG_OBJECT_KEYS);
  for (let i = 0; i < limit; i += 1) {
    const [k, v] = entries[i]!;
    out[k] = compactCompletedArgValue(v, depth + 1);
  }
  if (entries.length > MAX_COMPLETED_ARG_OBJECT_KEYS) {
    out._truncatedKeys = entries.length - MAX_COMPLETED_ARG_OBJECT_KEYS;
  }
  return out;
}

/**
 * Bound serialized tool arguments stored inside automatic `agentState.completedRequests` entries
 * so a single large Write/Bash payload cannot bloat `Session.agentState` and every `/v2/sessions`
 * list response. Payloads already within `maxBytes` are returned unchanged.
 */
export function compactCompletedAgentStateArguments(
  toolInput: unknown,
  maxBytes: number = MAX_COMPLETED_AGENT_STATE_ARGUMENTS_BYTES,
): unknown {
  let rawBytes: number;
  try {
    rawBytes = Buffer.byteLength(JSON.stringify(toolInput) ?? 'null', 'utf8');
  } catch {
    const fallback = Object.create(null) as Record<string, unknown>;
    fallback._truncated = true;
    return fallback;
  }
  if (rawBytes <= maxBytes) return toolInput;

  const compacted = compactCompletedArgValue(toolInput, 0);
  try {
    const compactedBytes = Buffer.byteLength(JSON.stringify(compacted) ?? 'null', 'utf8');
    if (compactedBytes <= maxBytes) return compacted;
  } catch {
    const fallback = Object.create(null) as Record<string, unknown>;
    fallback._truncated = true;
    fallback.originalBytes = rawBytes;
    return fallback;
  }
  const fallback = Object.create(null) as Record<string, unknown>;
  fallback._truncated = true;
  fallback.originalBytes = rawBytes;
  return fallback;
}

function hasSessionAllowlistRule(entry: unknown): boolean {
  if (!isStringKeyedRecord(entry)) return false;
  if (Object.prototype.hasOwnProperty.call(entry, 'remoteMediationSettlementId')) return false;
  if (entry['status'] !== 'approved') return false;
  const allowedTools = entry['allowedTools'];
  const allowTools = entry['allowTools'];
  const updatedPermissions = entry['updatedPermissions'];
  return (
    (Array.isArray(allowedTools) && allowedTools.length > 0)
    || (Array.isArray(allowTools) && allowTools.length > 0)
    || (Array.isArray(updatedPermissions) && updatedPermissions.length > 0)
  );
}

function completedRequestSortTimestamp(entry: unknown): number {
  if (!isStringKeyedRecord(entry)) return 0;
  const completedAt = entry['completedAt'];
  if (typeof completedAt === 'number' && Number.isFinite(completedAt)) return completedAt;
  const createdAt = entry['createdAt'];
  if (typeof createdAt === 'number' && Number.isFinite(createdAt)) return createdAt;
  return 0;
}

function estimateCompletedRequestJsonBytes(key: string, entry: unknown): number {
  try {
    return Buffer.byteLength(key, 'utf8') + Buffer.byteLength(JSON.stringify(entry) ?? 'null', 'utf8') + 4;
  } catch {
    return Buffer.byteLength(key, 'utf8') + 64;
  }
}

export function pruneCompletedAgentStateRequests<V>(
  completedRequests: Record<string, V>,
  options?: Readonly<{
    preserveIds?: Iterable<string>;
    maxPlainEntries?: number;
    maxPlainBytes?: number;
    maxAllowlistEntries?: number;
  }>,
): Record<string, V> {
  const entries = Object.entries(completedRequests);
  if (entries.length === 0) return completedRequests;

  const maxPlainEntries = Math.max(0, Math.trunc(options?.maxPlainEntries ?? MAX_RETAINED_COMPLETED_AGENT_STATE_REQUESTS));
  const maxPlainBytes = Math.max(0, Math.trunc(options?.maxPlainBytes ?? MAX_RETAINED_COMPLETED_AGENT_STATE_REQUESTS_BYTES));
  const maxAllowlistEntries = Math.max(0, Math.trunc(options?.maxAllowlistEntries ?? MAX_RETAINED_ALLOWLIST_COMPLETED_AGENT_STATE_REQUESTS));
  const preserveSet = new Set<string>(options?.preserveIds ?? []);

  type RankedEntry = Readonly<{ key: string; value: V; index: number; ts: number }>;
  const allowlist: RankedEntry[] = [];
  const plain: RankedEntry[] = [];
  const keptKeys = new Set<string>();
  let keptPlainCount = 0;
  let keptPlainBytes = 0;

  for (let index = 0; index < entries.length; index += 1) {
    const [key, value] = entries[index]!;
    const isAllowlist = hasSessionAllowlistRule(value);
    if (preserveSet.has(key)) {
      keptKeys.add(key);
      if (!isAllowlist) {
        keptPlainCount += 1;
        keptPlainBytes += estimateCompletedRequestJsonBytes(key, value);
      }
      continue;
    }
    const ranked: RankedEntry = { key, value, index, ts: completedRequestSortTimestamp(value) };
    if (isAllowlist) {
      allowlist.push(ranked);
    } else {
      plain.push(ranked);
    }
  }

  const byNewestFirst = (a: RankedEntry, b: RankedEntry): number => (b.ts - a.ts) || (b.index - a.index);

  if (allowlist.length > 0) {
    allowlist.sort(byNewestFirst);
    const keepCount = Math.min(allowlist.length, maxAllowlistEntries);
    for (let i = 0; i < keepCount; i += 1) {
      keptKeys.add(allowlist[i]!.key);
    }
  }

  if (plain.length > 0 && keptPlainCount < maxPlainEntries && keptPlainBytes < maxPlainBytes) {
    plain.sort(byNewestFirst);
    for (const item of plain) {
      if (keptPlainCount >= maxPlainEntries) break;
      const bytes = estimateCompletedRequestJsonBytes(item.key, item.value);
      if (keptPlainBytes + bytes > maxPlainBytes) continue;
      keptKeys.add(item.key);
      keptPlainCount += 1;
      keptPlainBytes += bytes;
    }
  }

  if (keptKeys.size === entries.length) {
    return completedRequests;
  }

  const out = Object.create(null) as Record<string, V>;
  for (const [key, value] of entries) {
    if (keptKeys.has(key)) {
      out[key] = value;
    }
  }
  return out;
}
