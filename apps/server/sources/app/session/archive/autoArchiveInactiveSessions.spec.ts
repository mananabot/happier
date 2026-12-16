import { describe, expect, it } from "vitest";

import {
    buildAutoArchiveCandidateIdsSql,
    classifyAutoArchiveCandidate,
    DEFAULT_SESSION_AUTO_ARCHIVE_BATCH_SIZE,
    DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_BYTES,
    DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS,
    DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_SEQ,
    DEFAULT_SESSION_AUTO_ARCHIVE_INTERVAL_MS,
    DEFAULT_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS,
    DEFAULT_SESSION_AUTO_ARCHIVE_STARTUP_DELAY_MS,
    isSessionAutoArchiveEnabled,
    resolveSessionAutoArchivePolicyFromEnv,
} from "./autoArchiveInactiveSessions";

describe("autoArchiveInactiveSessions policy, classification, and SQL builder", () => {
    it("resolves aggressive defaults, supports HAPPIER_/HAPPY_ env overrides, and clamps extreme idle windows", () => {
        expect(resolveSessionAutoArchivePolicyFromEnv({})).toEqual({
            intervalMs: DEFAULT_SESSION_AUTO_ARCHIVE_INTERVAL_MS,
            startupDelayMs: DEFAULT_SESSION_AUTO_ARCHIVE_STARTUP_DELAY_MS,
            bloatedIdleMs: DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS,
            bloatedBytes: DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_BYTES,
            bloatedSeq: DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_SEQ,
            staleIdleMs: DEFAULT_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS,
            batchSize: DEFAULT_SESSION_AUTO_ARCHIVE_BATCH_SIZE,
        });

        expect(resolveSessionAutoArchivePolicyFromEnv({
            HAPPIER_SESSION_AUTO_ARCHIVE_INTERVAL_MS: "",
            HAPPY_SESSION_AUTO_ARCHIVE_INTERVAL_MS: "60000",
            HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_BYTES: "65536",
            HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_SEQ: "5000",
            HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS: "43200000",
            HAPPIER_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS: "0",
            HAPPIER_SESSION_AUTO_ARCHIVE_BATCH_SIZE: "999",
            HAPPIER_SESSION_AUTO_ARCHIVE_STARTUP_DELAY_MS: "0",
        })).toEqual({
            intervalMs: 60_000,
            startupDelayMs: 0,
            bloatedIdleMs: 43_200_000,
            bloatedBytes: 65_536,
            bloatedSeq: 5_000,
            staleIdleMs: 0,
            batchSize: 200,
        });

        const extreme = resolveSessionAutoArchivePolicyFromEnv({
            HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS: String(Number.MAX_SAFE_INTEGER),
            HAPPIER_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS: String(Number.MAX_SAFE_INTEGER),
        });
        expect(Number.isNaN(new Date(Date.now() - extreme.bloatedIdleMs).getTime())).toBe(false);
        expect(Number.isNaN(new Date(Date.now() - extreme.staleIdleMs).getTime())).toBe(false);
    });

    it("falls back to defaults on invalid env values and disables cleanly when thresholds are zero", () => {
        const invalid = resolveSessionAutoArchivePolicyFromEnv({
            HAPPIER_SESSION_AUTO_ARCHIVE_INTERVAL_MS: "-1",
            HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_BYTES: "abc",
            HAPPIER_SESSION_AUTO_ARCHIVE_BATCH_SIZE: "0",
        });
        expect(invalid.intervalMs).toBe(DEFAULT_SESSION_AUTO_ARCHIVE_INTERVAL_MS);
        expect(invalid.bloatedBytes).toBe(DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_BYTES);
        expect(invalid.batchSize).toBe(DEFAULT_SESSION_AUTO_ARCHIVE_BATCH_SIZE);

        expect(isSessionAutoArchiveEnabled(invalid)).toBe(true);
        expect(isSessionAutoArchiveEnabled({ ...invalid, intervalMs: 0 })).toBe(false);
        expect(isSessionAutoArchiveEnabled({ ...invalid, bloatedIdleMs: 0, staleIdleMs: 0 })).toBe(false);
        expect(isSessionAutoArchiveEnabled({ ...invalid, bloatedBytes: 0, bloatedSeq: 0, staleIdleMs: 0 })).toBe(false);
        expect(isSessionAutoArchiveEnabled({ ...invalid, bloatedIdleMs: 0, staleIdleMs: 1000 })).toBe(true);
    });

    it("classifies bloated (bytes or seq) and stale sessions using max(lastActiveAt, updatedAt)", () => {
        const policy = resolveSessionAutoArchivePolicyFromEnv({});
        const nowMs = Date.UTC(2026, 11, 16, 12, 0, 0);
        const hourMs = 60 * 60 * 1000;
        const dayMs = 24 * hourMs;

        const bloatedUtf8 = classifyAutoArchiveCandidate({
            metadata: "中".repeat(12_000),
            agentState: null,
            seq: 10,
            lastActiveAt: new Date(nowMs - 25 * hourMs),
            updatedAt: new Date(nowMs - 25 * hourMs),
        }, policy, nowMs);
        expect(bloatedUtf8).toMatchObject({ eligible: true, reason: "bloated", payloadBytes: 36_000 });

        const bloatedSeq = classifyAutoArchiveCandidate({
            metadata: "{}",
            agentState: "{}",
            seq: 2_000,
            lastActiveAt: new Date(nowMs - 25 * hourMs),
            updatedAt: new Date(nowMs - 25 * hourMs),
        }, policy, nowMs);
        expect(bloatedSeq).toMatchObject({ eligible: true, reason: "bloated" });

        const recentlyUnarchived = classifyAutoArchiveCandidate({
            metadata: "x".repeat(40_000),
            agentState: "y".repeat(40_000),
            seq: 5_000,
            lastActiveAt: new Date(nowMs - 30 * dayMs),
            updatedAt: new Date(nowMs - 2 * hourMs),
        }, policy, nowMs);
        expect(recentlyUnarchived.eligible).toBe(false);

        const smallRecent = classifyAutoArchiveCandidate({
            metadata: "{}",
            agentState: "{}",
            seq: 50,
            lastActiveAt: new Date(nowMs - 3 * dayMs),
            updatedAt: new Date(nowMs - 3 * dayMs),
        }, policy, nowMs);
        expect(smallRecent.eligible).toBe(false);

        const smallStale = classifyAutoArchiveCandidate({
            metadata: "{}",
            agentState: "{}",
            seq: 50,
            lastActiveAt: new Date(nowMs - 8 * dayMs),
            updatedAt: new Date(nowMs - 8 * dayMs),
        }, policy, nowMs);
        expect(smallStale).toMatchObject({ eligible: true, reason: "stale" });
    });

    it("builds dialect-safe SQL with placeholders strictly matching value order across sqlite, postgres, and mysql", () => {
        const policy = resolveSessionAutoArchivePolicyFromEnv({});
        const now = new Date(Date.UTC(2026, 11, 16, 12, 0, 0));

        const sqlite = buildAutoArchiveCandidateIdsSql({
            dialect: "sqlite",
            accountId: "acct-1",
            policy,
            now,
            limit: 26,
        })!;
        expect(sqlite.sql.match(/\?/g)?.length).toBe(sqlite.values.length);
        expect(sqlite.values).toEqual([
            "acct-1",
            "waiting",
            now.getTime() - policy.bloatedIdleMs,
            now.getTime() - policy.bloatedIdleMs,
            policy.bloatedBytes,
            policy.bloatedSeq,
            now.getTime() - policy.staleIdleMs,
            now.getTime() - policy.staleIdleMs,
            now.getTime(),
            26,
        ]);
        expect(sqlite.sql).toContain('+"lastActiveAt" < ?');
        expect(sqlite.sql).toContain('+"updatedAt" < ?');

        const postgres = buildAutoArchiveCandidateIdsSql({
            dialect: "postgres",
            accountId: "acct-1",
            policy,
            now,
            limit: 26,
        })!;
        const pgPlaceholders = postgres.sql.match(/\$\d+/g) ?? [];
        expect(pgPlaceholders).toEqual(Array.from({ length: postgres.values.length }, (_, i) => `$${i + 1}`));
        expect(postgres.values[0]).toBe("acct-1");
        expect(postgres.values[1]).toBe("waiting");
        expect(postgres.values[postgres.values.length - 1]).toBe(26);
        expect(postgres.sql).toContain("OCTET_LENGTH");

        const mysql = buildAutoArchiveCandidateIdsSql({
            dialect: "mysql",
            accountId: "acct-1",
            policy: { ...policy, staleIdleMs: 0 },
            now,
            limit: 10,
        })!;
        expect(mysql.sql.match(/\?/g)?.length).toBe(mysql.values.length);
        expect(mysql.sql).toContain("`Session`");
        expect(mysql.values[0]).toBe("acct-1");
        expect(mysql.values[mysql.values.length - 1]).toBe(10);
    });
});
