import { describe, expect, it, vi } from 'vitest';

import {
  compactAcpToolPayload,
  createAcpToolCallRevisionPublisher,
  resolveAcpToolPayloadMaxBytesFromEnv,
} from './AcpToolCallRevisionPublisher';

describe('AcpToolCallRevisionPublisher payload compaction', () => {
  it('returns payloads within budget untouched', () => {
    const small = { stdout: 'hello world', exitCode: 0, _acp: { kind: 'execute' } };
    expect(compactAcpToolPayload(small, 24 * 1024)).toBe(small);
  });

  it('truncates oversized tool outputs with head+tail preservation and keeps _acp metadata', () => {
    const output = {
      stdout: `HEAD_MARKER_${'a'.repeat(40_000)}_TAIL_MARKER`,
      exitCode: 0,
      _acp: { kind: 'execute', title: 'Run probe' },
    };
    const compacted = compactAcpToolPayload(output, 16 * 1024) as Record<string, unknown>;
    expect(Object.getPrototypeOf(compacted)).toBe(null);
    expect(compacted.exitCode).toBe(0);
    expect(compacted._acp).toEqual({ kind: 'execute', title: 'Run probe' });
    expect(typeof compacted.stdout).toBe('string');
    expect(compacted.stdout as string).toContain('HEAD_MARKER_');
    expect(compacted.stdout as string).toContain('_TAIL_MARKER');
    expect(compacted.stdout as string).toContain('[truncated ');
    expect(Buffer.byteLength(JSON.stringify(compacted), 'utf8')).toBeLessThanOrEqual(16 * 1024);
  });

  it('does not allow __proto__ hijacking when compacting objects', () => {
    const raw = JSON.parse(`{"__proto__":{"polluted":true},"stdout":"${'z'.repeat(40_000)}"}`);
    const compacted = compactAcpToolPayload(raw, 8 * 1024) as Record<string, unknown>;
    expect(Object.getPrototypeOf(compacted)).toBe(null);
    expect(Object.prototype.hasOwnProperty.call(compacted, '__proto__')).toBe(true);
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined();
  });

  it('respects HAPPIER_ACP_TOOL_PAYLOAD_MAX_BYTES=0 to disable truncation', () => {
    expect(resolveAcpToolPayloadMaxBytesFromEnv({ HAPPIER_ACP_TOOL_PAYLOAD_MAX_BYTES: '0' })).toBe(0);
    const large = { stdout: 'x'.repeat(50_000) };
    expect(compactAcpToolPayload(large, 0)).toBe(large);
  });

  it('compacts oversized inputs and outputs when publishing via sendAcp', () => {
    const sendAcp = vi.fn();
    const publisher = createAcpToolCallRevisionPublisher({
      provider: 'agy',
      namespace: { type: 'main' },
      sendAcp,
    });

    publisher.publishCall({
      callId: 'c1',
      toolName: 'Bash',
      input: { CommandLine: 'echo ' + 'a'.repeat(50_000) },
    });
    publisher.publishResult({
      callId: 'c1',
      toolName: 'Bash',
      output: { output: 'BEGIN_' + 'b'.repeat(60_000) + '_END', _acp: { kind: 'execute' } },
    });

    expect(sendAcp).toHaveBeenCalledTimes(2);
    const callBody = sendAcp.mock.calls[0]![1];
    const resultBody = sendAcp.mock.calls[1]![1];
    expect(Buffer.byteLength(JSON.stringify(callBody.input), 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(Buffer.byteLength(JSON.stringify(resultBody.output), 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(resultBody.output.output).toContain('BEGIN_');
    expect(resultBody.output.output).toContain('_END');
  });

  it('strictly enforces maxBytes on adversarial nested _acp, 50 KiB keys, multibyte UTF-8, and tiny budgets', () => {
    const nestedAcp: Record<string, unknown> = {};
    for (let i = 0; i < 8; i += 1) {
      nestedAcp[`k${i}`] = Array.from({ length: 8 }, () => '中'.repeat(1_000));
    }
    const cjkPayload = { _acp: nestedAcp, exit_code: 1, ok: false, error: 'boom' };
    const compactedCjk = compactAcpToolPayload(cjkPayload, 24 * 1024) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(compactedCjk), 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(compactedCjk.exit_code).toBe(1);
    expect(compactedCjk.ok).toBe(false);

    const hugeKeyPayload = { _acp: { ['k'.repeat(50_000)]: 1 }, exitCode: 2 };
    const compactedKey = compactAcpToolPayload(hugeKeyPayload, 24 * 1024) as Record<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify(compactedKey), 'utf8')).toBeLessThanOrEqual(24 * 1024);
    expect(compactedKey.exitCode).toBe(2);

    const tinyBudget = compactAcpToolPayload({ stdout: '中'.repeat(1_000), exit_code: 1 }, 256);
    expect(Buffer.byteLength(JSON.stringify(tinyBudget), 'utf8')).toBeLessThanOrEqual(256);

    const emoji = '🚀'.repeat(5_000);
    const compactedEmoji = compactAcpToolPayload({ stdout: emoji }, 4 * 1024) as { stdout: string };
    expect(Buffer.byteLength(JSON.stringify(compactedEmoji), 'utf8')).toBeLessThanOrEqual(4 * 1024);
    // Must not split UTF-16 surrogate pairs into lone surrogates.
    expect(Buffer.from(compactedEmoji.stdout, 'utf8').toString('utf8')).toBe(compactedEmoji.stdout);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(compactedEmoji.stdout)).toBe(false);

    const passthrough = { stdout: 'x'.repeat(30_000) };
    expect(compactAcpToolPayload(passthrough, Number.NaN)).toBe(passthrough);
  });
});
