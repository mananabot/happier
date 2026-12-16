import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { activityCache } from "@/app/presence/sessionCache";
import { db } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";

const emitUpdate = vi.fn();
vi.mock("@/app/events/eventRouter", async () => {
    const actual = await vi.importActual<typeof import("@/app/events/eventRouter")>("@/app/events/eventRouter");
    return {
        ...actual,
        eventRouter: {
            ...actual.eventRouter,
            emitUpdate,
        },
    };
});

async function backdateSessionTimestamps(sessionId: string, lastActiveAt: Date, updatedAt: Date): Promise<void> {
    await db.$executeRaw`
        UPDATE "Session"
        SET "lastActiveAt" = ${lastActiveAt.getTime()}, "updatedAt" = ${updatedAt.getTime()}
        WHERE "id" = ${sessionId}
    `;
}

describe("autoArchiveInactiveSessions (sqlite integration)", () => {
    let harness: LightSqliteHarness;

    beforeAll(async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "auto-archive-sessions-",
        });
    });

    afterAll(async () => {
        activityCache.shutdown();
        await harness.close();
    });

    beforeEach(async () => {
        emitUpdate.mockReset();
        activityCache.shutdown();
        harness.resetEnv();
        await harness.resetDbTables([
            () => db.globalLock.deleteMany(),
            () => db.sessionAttentionStanding.deleteMany(),
            () => db.sessionPin.deleteMany(),
            () => db.sessionShare.deleteMany(),
            () => db.accountChange.deleteMany(),
            () => db.session.deleteMany(),
            () => db.account.deleteMany(),
        ]);
    });

    it("uses Session_accountId_archivedAt_idx without temp B-tree sort and protects active, pinned, standing/reminder, pending, recent, and unarchived sessions", async () => {
        const {
            autoArchiveInactiveSessionsOnce,
            buildAutoArchiveCandidateIdsSql,
            resolveSessionAutoArchivePolicyFromEnv,
        } = await import("./autoArchiveInactiveSessions");

        await db.account.createMany({
            data: [{ id: "owner" }, { id: "shared-user" }],
        });

        const now = new Date();
        const nowMs = now.getTime();
        const hourMs = 60 * 60 * 1000;
        const dayMs = 24 * hourMs;
        const bloatedPayload = "x".repeat(40_000);
        const policy = resolveSessionAutoArchivePolicyFromEnv({});

        // Verify SQLite query plan uses Session_accountId_archivedAt_idx and no temp B-tree.
        const built = buildAutoArchiveCandidateIdsSql({
            dialect: "sqlite",
            accountId: "owner",
            policy,
            now,
            limit: 25,
        })!;
        const planRows = await db.$queryRawUnsafe<Array<{ detail: string }>>(
            `EXPLAIN QUERY PLAN ${built.sql}`,
            ...built.values,
        );
        const planText = planRows.map((row) => row.detail).join("\n");
        expect(planText).toContain("Session_accountId_archivedAt_idx");
        expect(planText).not.toContain("TEMP B-TREE");

        const seedSession = async (params: {
            id: string;
            active?: boolean;
            metadata?: string;
            agentState?: string | null;
            seq?: number;
            pendingCount?: number;
            pendingBlockedCount?: number;
            pendingPermissionRequestCount?: number;
            pendingUserActionRequestCount?: number;
            pendingActivationStatus?: string | null;
            archivedAt?: Date | null;
            runtimeActivityState?: string;
            runtimeActivityActiveCount?: number;
            runtimeActivityObservedAt?: bigint | null;
            runtimeActivityRevision?: bigint;
            idleMs: number;
            updatedIdleMs?: number;
        }) => {
            await db.session.create({
                data: {
                    id: params.id,
                    tag: `tag-${params.id}`,
                    accountId: "owner",
                    metadata: params.metadata ?? "{}",
                    agentState: params.agentState ?? null,
                    seq: params.seq ?? 10,
                    active: params.active ?? false,
                    pendingCount: params.pendingCount ?? 0,
                    pendingBlockedCount: params.pendingBlockedCount ?? 0,
                    pendingPermissionRequestCount: params.pendingPermissionRequestCount ?? 0,
                    pendingUserActionRequestCount: params.pendingUserActionRequestCount ?? 0,
                    pendingActivationStatus: params.pendingActivationStatus ?? null,
                    archivedAt: params.archivedAt ?? null,
                    runtimeActivityState: params.runtimeActivityState ?? "unknown",
                    runtimeActivityActiveCount: params.runtimeActivityActiveCount ?? 0,
                    runtimeActivityObservedAt: params.runtimeActivityObservedAt ?? null,
                    runtimeActivityRevision: params.runtimeActivityRevision ?? BigInt(0),
                },
            });
            await backdateSessionTimestamps(
                params.id,
                new Date(nowMs - params.idleMs),
                new Date(nowMs - (params.updatedIdleMs ?? params.idleMs)),
            );
        };

        // Eligible sessions:
        await seedSession({
            id: "bloated-bytes",
            metadata: "{}",
            agentState: bloatedPayload,
            seq: 50,
            idleMs: 26 * hourMs,
            runtimeActivityState: "active",
            runtimeActivityActiveCount: 1,
            runtimeActivityObservedAt: BigInt(nowMs - 26 * hourMs),
            runtimeActivityRevision: BigInt(5),
        });
        await db.sessionShare.create({
            data: {
                sessionId: "bloated-bytes",
                sharedByUserId: "owner",
                sharedWithUserId: "shared-user",
            },
        });
        await seedSession({ id: "bloated-seq", metadata: "{}", agentState: "{}", seq: 2_500, idleMs: 30 * hourMs });
        await seedSession({ id: "stale-small", metadata: "{}", agentState: "{}", seq: 5, idleMs: 8 * dayMs });
        await seedSession({ id: "expired-reminder", agentState: bloatedPayload, idleMs: 10 * dayMs });
        await db.sessionAttentionStanding.create({
            data: {
                accountId: "owner",
                sessionId: "expired-reminder",
                standing: false,
                remindAt: new Date(nowMs - hourMs),
            },
        });

        // Protected sessions:
        await seedSession({ id: "active-bloated", active: true, agentState: bloatedPayload, seq: 9_000, idleMs: 10 * dayMs });
        await seedSession({ id: "observed-active", active: false, agentState: bloatedPayload, seq: 9_000, idleMs: 10 * dayMs });
        await seedSession({ id: "pinned-bloated", agentState: bloatedPayload, seq: 9_000, idleMs: 10 * dayMs });
        await db.sessionPin.create({ data: { accountId: "owner", sessionId: "pinned-bloated" } });
        await seedSession({ id: "standing-bloated", agentState: bloatedPayload, idleMs: 10 * dayMs });
        await db.sessionAttentionStanding.create({
            data: { accountId: "owner", sessionId: "standing-bloated", standing: true },
        });
        await seedSession({ id: "future-reminder", agentState: bloatedPayload, idleMs: 10 * dayMs });
        await db.sessionAttentionStanding.create({
            data: {
                accountId: "owner",
                sessionId: "future-reminder",
                standing: false,
                remindAt: new Date(nowMs + dayMs),
            },
        });
        await seedSession({ id: "pending-msg", agentState: bloatedPayload, pendingCount: 1, idleMs: 10 * dayMs });
        await seedSession({ id: "pending-blocked", agentState: bloatedPayload, pendingBlockedCount: 1, idleMs: 10 * dayMs });
        await seedSession({ id: "pending-perm", agentState: bloatedPayload, pendingPermissionRequestCount: 1, idleMs: 10 * dayMs });
        await seedSession({ id: "pending-uact", agentState: bloatedPayload, pendingUserActionRequestCount: 1, idleMs: 10 * dayMs });
        await seedSession({ id: "pending-activation", agentState: bloatedPayload, pendingActivationStatus: "waiting", idleMs: 10 * dayMs });
        await seedSession({ id: "recent-bloated", agentState: bloatedPayload, idleMs: 12 * hourMs });
        await seedSession({ id: "medium-small", metadata: "{}", agentState: "{}", seq: 20, idleMs: 3 * dayMs });
        await seedSession({ id: "already-archived", agentState: bloatedPayload, idleMs: 10 * dayMs, archivedAt: new Date(nowMs - 5 * dayMs) });

        const isObservedSpy = vi
            .spyOn(activityCache, "isSessionObservedActive")
            .mockImplementation((sessionId: string) => sessionId === "observed-active");

        try {
            const result = await autoArchiveInactiveSessionsOnce({ policy, now });

            expect(result.archivedCount).toBe(4);
            expect(result.archivedBloatedCount).toBe(3);
            expect(result.archivedStaleCount).toBe(1);
            expect(result.errorCount).toBe(0);
            expect(new Set(result.archivedSessionIds)).toEqual(
                new Set(["bloated-bytes", "bloated-seq", "stale-small", "expired-reminder"]),
            );

            const rows = await db.session.findMany({
                select: { id: true, archivedAt: true, runtimeActivityState: true, runtimeActivityActiveCount: true },
            });
            const byId = new Map(rows.map((r) => [r.id, r]));

            expect(byId.get("bloated-bytes")?.archivedAt?.getTime()).toBe(nowMs);
            expect(byId.get("bloated-bytes")?.runtimeActivityState).toBe("unknown");
            expect(byId.get("bloated-bytes")?.runtimeActivityActiveCount).toBe(0);
            expect(byId.get("bloated-seq")?.archivedAt?.getTime()).toBe(nowMs);
            expect(byId.get("stale-small")?.archivedAt?.getTime()).toBe(nowMs);
            expect(byId.get("expired-reminder")?.archivedAt?.getTime()).toBe(nowMs);

            for (const protectedId of [
                "active-bloated",
                "observed-active",
                "pinned-bloated",
                "standing-bloated",
                "future-reminder",
                "pending-msg",
                "pending-blocked",
                "pending-perm",
                "pending-uact",
                "pending-activation",
                "recent-bloated",
                "medium-small",
            ]) {
                expect(byId.get(protectedId)?.archivedAt, `expected ${protectedId} to stay unarchived`).toBeNull();
            }

            // Owner + shared-user for bloated-bytes + owner for the other 3 archived sessions = 5 events
            expect(emitUpdate).toHaveBeenCalledTimes(5);
            expect(emitUpdate).toHaveBeenCalledWith(expect.objectContaining({
                userId: "shared-user",
                recipientFilter: { type: "all-interested-in-session", sessionId: "bloated-bytes" },
            }));

            // Verify unarchive refreshes updatedAt and prevents immediate re-archival.
            const archivedBefore = byId.get("bloated-bytes")!.archivedAt!;
            const unarchived = await db.session.updateMany({
                where: { id: "bloated-bytes", archivedAt: archivedBefore },
                data: { archivedAt: null },
            });
            expect(unarchived.count).toBe(1);

            const refreshedRow = await db.session.findUniqueOrThrow({
                where: { id: "bloated-bytes" },
                select: { archivedAt: true, updatedAt: true },
            });
            expect(refreshedRow.archivedAt).toBeNull();
            expect(refreshedRow.updatedAt.getTime()).toBeGreaterThanOrEqual(nowMs - 5_000);

            const secondSweep = await autoArchiveInactiveSessionsOnce({
                policy,
                now: new Date(nowMs + 60_000),
            });
            expect(secondSweep.archivedCount).toBe(0);
            expect(
                (await db.session.findUniqueOrThrow({ where: { id: "bloated-bytes" }, select: { archivedAt: true } })).archivedAt,
            ).toBeNull();
        } finally {
            isObservedSpy.mockRestore();
        }
    });

    it("does not starve bloated sessions behind 300 older small inactive sessions when staleIdleMs is 0", async () => {
        const { autoArchiveInactiveSessionsOnce, resolveSessionAutoArchivePolicyFromEnv } = await import("./autoArchiveInactiveSessions");
        await db.account.create({ data: { id: "owner" } });

        const now = new Date();
        const nowMs = now.getTime();
        const hourMs = 60 * 60 * 1000;

        // Seed 300 small inactive sessions older than 24h
        await db.session.createMany({
            data: Array.from({ length: 300 }, (_, i) => ({
                id: `small-${String(i).padStart(3, "0")}`,
                tag: `small-${i}`,
                accountId: "owner",
                metadata: "{}",
                active: false,
            })),
        });
        await db.$executeRaw`
            UPDATE "Session"
            SET "lastActiveAt" = ${nowMs - 72 * hourMs}, "updatedAt" = ${nowMs - 72 * hourMs}
            WHERE "accountId" = 'owner'
        `;

        // Seed 1 newer bloated session (26h idle)
        await db.session.create({
            data: {
                id: "bloated-target",
                tag: "bloated-target",
                accountId: "owner",
                metadata: "{}",
                agentState: "x".repeat(40_000),
                active: false,
            },
        });
        await backdateSessionTimestamps("bloated-target", new Date(nowMs - 26 * hourMs), new Date(nowMs - 26 * hourMs));

        const policy = resolveSessionAutoArchivePolicyFromEnv({
            HAPPIER_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS: "0",
        });
        const res = await autoArchiveInactiveSessionsOnce({ policy, now });
        expect(res.archivedSessionIds).toEqual(["bloated-target"]);
        expect(res.archivedCount).toBe(1);
        expect(res.hasMore).toBe(false);
    });

    it("isolates per-session failures, respects mid-sweep cancellation, paginates batches, and stops worker cleanly", async () => {
        const { autoArchiveInactiveSessionsOnce, resolveSessionAutoArchivePolicyFromEnv } = await import("./autoArchiveInactiveSessions");
        const { startSessionAutoArchiveWorker } = await import("./startSessionAutoArchiveWorker");

        await db.account.create({ data: { id: "owner" } });
        const now = new Date();
        const nowMs = now.getTime();
        const dayMs = 24 * 60 * 60 * 1000;

        // Seed one session with invalid runtimeActivity (active without observedAt -> throws inside writeProjection)
        // plus 3 valid old sessions.
        await db.session.create({
            data: {
                id: "corrupt-activity",
                tag: "corrupt-activity",
                accountId: "owner",
                metadata: "{}",
                active: false,
                runtimeActivityState: "active",
                runtimeActivityActiveCount: 1,
                runtimeActivityObservedAt: null,
            },
        });
        await backdateSessionTimestamps("corrupt-activity", new Date(nowMs - 15 * dayMs), new Date(nowMs - 15 * dayMs));

        for (const [id, days] of [
            ["old-1", 12],
            ["old-2", 11],
            ["old-3", 10],
        ] as const) {
            await db.session.create({
                data: { id, tag: id, accountId: "owner", metadata: "{}", active: false },
            });
            await backdateSessionTimestamps(id, new Date(nowMs - days * dayMs), new Date(nowMs - days * dayMs));
        }

        const policy = resolveSessionAutoArchivePolicyFromEnv({
            HAPPIER_SESSION_AUTO_ARCHIVE_BATCH_SIZE: "2",
        });

        // Per-session failure is isolated: corrupt-activity fails and is skipped, while valid sessions still archive.
        const first = await autoArchiveInactiveSessionsOnce({ policy, now });
        expect(first.errorCount).toBe(1);
        expect(first.archivedCount).toBeGreaterThanOrEqual(1);
        expect(first.archivedSessionIds).not.toContain("corrupt-activity");

        // Mid-sweep cancellation stops immediately after 1 session
        await db.session.delete({ where: { id: "corrupt-activity" } });
        for (const id of ["cancel-1", "cancel-2"]) {
            await db.session.create({ data: { id, tag: id, accountId: "owner", metadata: "{}", active: false } });
            await backdateSessionTimestamps(id, new Date(nowMs - 10 * dayMs), new Date(nowMs - 10 * dayMs));
        }
        let checks = 0;
        const cancelled = await autoArchiveInactiveSessionsOnce({
            policy: { ...policy, batchSize: 10 },
            now,
            shouldContinue: () => {
                checks += 1;
                // Allow account fetch + 1st candidate archive, then abort before 2nd candidate
                return checks <= 3;
            },
        });
        expect(cancelled.aborted).toBe(true);
        expect(cancelled.archivedCount).toBe(1);

        // Disabled worker returns null
        expect(startSessionAutoArchiveWorker({ policy: { ...policy, intervalMs: 0 } })).toBeNull();

        // Enabled worker executes startup sweep and stops cleanly releasing lock
        await db.session.deleteMany();
        await db.session.create({
            data: { id: "worker-target", tag: "worker-target", accountId: "owner", metadata: "x".repeat(40_000), active: false },
        });
        await backdateSessionTimestamps("worker-target", new Date(nowMs - 2 * dayMs), new Date(nowMs - 2 * dayMs));

        const worker = startSessionAutoArchiveWorker({
            policy: { ...policy, batchSize: 10, startupDelayMs: 10, intervalMs: 60_000 },
        });
        expect(worker).not.toBeNull();
        for (let i = 0; i < 40; i += 1) {
            const row = await db.session.findUnique({ where: { id: "worker-target" }, select: { archivedAt: true } });
            if (row?.archivedAt) break;
            await new Promise((r) => setTimeout(r, 25));
        }
        await worker?.stop();

        const archived = await db.session.findUnique({ where: { id: "worker-target" }, select: { archivedAt: true } });
        expect(archived?.archivedAt).not.toBeNull();
        expect(await db.globalLock.count({ where: { key: "server.sessionAutoArchive.sweep" } })).toBe(0);
    });
});
