import { describe, expect, it } from 'vitest';

import type { AgentState } from '@/api/types';

import {
  applyAgentStateRequestPushNotifiedAt,
  cloneStringKeyedRecordToNullProto,
  compactCompletedAgentStateArguments,
  MAX_COMPLETED_AGENT_STATE_ARGUMENTS_BYTES,
} from './agentStateRecords';

describe('agentStateRecords', () => {
  it('clones records to null-prototype objects (including __proto__ keys)', () => {
    const input = JSON.parse('{"a":1,"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const cloned = cloneStringKeyedRecordToNullProto(input);
    expect(Object.getPrototypeOf(cloned)).toBe(null);
    expect(cloned.a).toBe(1);
    expect((cloned as any)['__proto__']).toEqual({ polluted: true });
  });

  it('applies pushNotifiedAt without prototype mutation for __proto__ request ids', () => {
    const state: AgentState = {
      capabilities: {},
      requests: JSON.parse('{"__proto__":{"tool":"Write","arguments":{},"createdAt":1}}'),
      completedRequests: {},
    } as any;

    const next = applyAgentStateRequestPushNotifiedAt({ state, permissionId: '__proto__', notifiedAtMs: 123 });
    expect(Object.getPrototypeOf(next.requests as any)).toBe(null);
    expect(((next.requests as any)['__proto__'] as any).pushNotifiedAt).toBe(123);
    expect(({} as any).polluted).toBeUndefined();
  });

  it('compacts oversized tool arguments with null-prototype objects and without __proto__ hijacking', () => {
    const input = JSON.parse(
      `{"__proto__":{"polluted":true},"content":"${'a'.repeat(8192)}"}`,
    ) as Record<string, unknown>;
    const compacted = compactCompletedAgentStateArguments(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(compacted)).toBe(null);
    expect(Object.prototype.hasOwnProperty.call(compacted, '__proto__')).toBe(true);
    expect((compacted as any)['__proto__']).toEqual({ polluted: true });
    expect(({} as any).polluted).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(compacted), 'utf8')).toBeLessThanOrEqual(
      MAX_COMPLETED_AGENT_STATE_ARGUMENTS_BYTES,
    );
  });

  it('returns small arguments unchanged and falls back safely on circular inputs', () => {
    const small = { path: '/tmp/a.ts' };
    expect(compactCompletedAgentStateArguments(small)).toBe(small);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const compacted = compactCompletedAgentStateArguments(circular) as Record<string, unknown>;
    expect(Object.getPrototypeOf(compacted)).toBe(null);
    expect(compacted._truncated).toBe(true);
  });
});

