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

export const MAX_RETAINED_COMPLETED_AGENT_STATE_REQUESTS = 100;
export const MAX_RETAINED_COMPLETED_AGENT_STATE_REQUESTS_BYTES = 128 * 1024;
export const MAX_RETAINED_ALLOWLIST_COMPLETED_AGENT_STATE_REQUESTS = 500;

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
