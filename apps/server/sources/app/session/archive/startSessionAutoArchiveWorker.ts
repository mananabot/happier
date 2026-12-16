import { db, isPrismaErrorCode } from "@/storage/db";
import { randomKeyNaked } from "@/utils/keys/randomKeyNaked";
import { log, warn } from "@/utils/logging/log";
import { shutdownSignal } from "@/utils/process/shutdown";

import {
    autoArchiveInactiveSessionsOnce,
    isSessionAutoArchiveEnabled,
    resolveSessionAutoArchivePolicyFromEnv,
    type SessionAutoArchivePolicy,
} from "./autoArchiveInactiveSessions";

const AUTO_ARCHIVE_SWEEP_LOCK_KEY = "server.sessionAutoArchive.sweep";
const MIN_LOCK_TTL_MS = 60_000;

async function acquireSessionAutoArchiveSweepLock(params: Readonly<{
    ttlMs: number;
    now?: Date;
}>): Promise<{ release: () => Promise<void> } | null> {
    const now = params.now ?? new Date();
    const ttlMs = Math.max(MIN_LOCK_TTL_MS, params.ttlMs);
    const expiresAt = new Date(now.getTime() + ttlMs);
    const value = randomKeyNaked(16);

    try {
        await db.globalLock.create({
            data: {
                key: AUTO_ARCHIVE_SWEEP_LOCK_KEY,
                value,
                expiresAt,
            },
        });
        return {
            release: async () => {
                await db.globalLock.deleteMany({
                    where: {
                        key: AUTO_ARCHIVE_SWEEP_LOCK_KEY,
                        value,
                    },
                }).catch(() => {});
            },
        };
    } catch (error) {
        if (!isPrismaErrorCode(error, "P2002")) {
            throw error;
        }
        const updated = await db.globalLock.updateMany({
            where: {
                key: AUTO_ARCHIVE_SWEEP_LOCK_KEY,
                expiresAt: { lt: now },
            },
            data: {
                value,
                expiresAt,
            },
        });
        if (updated.count !== 1) return null;

        const current = await db.globalLock.findUnique({
            where: { key: AUTO_ARCHIVE_SWEEP_LOCK_KEY },
            select: { value: true },
        });
        if (!current || current.value !== value) return null;

        return {
            release: async () => {
                await db.globalLock.deleteMany({
                    where: {
                        key: AUTO_ARCHIVE_SWEEP_LOCK_KEY,
                        value,
                    },
                }).catch(() => {});
            },
        };
    }
}

export function startSessionAutoArchiveWorker(params?: Readonly<{
    env?: NodeJS.ProcessEnv;
    policy?: SessionAutoArchivePolicy;
}>): { stop: () => Promise<void> } | null {
    const policy = params?.policy ?? resolveSessionAutoArchivePolicyFromEnv(params?.env ?? process.env);
    if (!isSessionAutoArchiveEnabled(policy)) {
        return null;
    }

    let stopped = shutdownSignal.aborted;
    let inFlight: Promise<void> | null = null;
    let rollingAfterAccountId: string | null = null;

    const shouldContinue = (): boolean => !stopped && !shutdownSignal.aborted;

    const run = async (reason: "startup" | "interval"): Promise<void> => {
        if (!shouldContinue() || inFlight) return;
        const promise = (async () => {
            let lock: Awaited<ReturnType<typeof acquireSessionAutoArchiveSweepLock>> = null;
            try {
                lock = await acquireSessionAutoArchiveSweepLock({
                    ttlMs: Math.min(Math.max(MIN_LOCK_TTL_MS, policy.intervalMs), 30 * 60 * 1000),
                });
                if (!lock || !shouldContinue()) return;
                const result = await autoArchiveInactiveSessionsOnce({
                    policy,
                    afterAccountId: rollingAfterAccountId,
                    shouldContinue,
                });
                rollingAfterAccountId = result.hasMore ? result.nextAfterAccountId : null;
                if (result.archivedCount > 0) {
                    log(
                        {
                            module: "session-auto-archive",
                            event: "sessions-auto-archived",
                            reason,
                            archivedCount: result.archivedCount,
                            archivedBloatedCount: result.archivedBloatedCount,
                            archivedStaleCount: result.archivedStaleCount,
                            archivedPayloadBytes: result.archivedPayloadBytes,
                            scannedAccounts: result.scannedAccounts,
                            errorCount: result.errorCount,
                            hasMore: result.hasMore,
                            aborted: result.aborted,
                            archivedSessionIds: result.archivedSessionIds,
                        },
                        `Auto-archived ${result.archivedCount} inactive session(s) (${result.archivedBloatedCount} bloated, ${result.archivedStaleCount} stale, ${Math.round(result.archivedPayloadBytes / 1024)} KiB)`,
                    );
                }
            } catch (error) {
                warn(
                    {
                        module: "session-auto-archive",
                        event: "session-auto-archive-failed",
                        reason,
                        error: error instanceof Error ? error.message : String(error),
                    },
                    "Session auto-archive sweep failed",
                );
            } finally {
                await lock?.release();
            }
        })();
        inFlight = promise;
        try {
            await promise;
        } finally {
            if (inFlight === promise) {
                inFlight = null;
            }
        }
    };

    const startupTimer = setTimeout(() => {
        void run("startup");
    }, policy.startupDelayMs);
    startupTimer.unref?.();

    const intervalTimer = setInterval(() => {
        void run("interval");
    }, policy.intervalMs);
    intervalTimer.unref?.();

    const cancelTimers = (): void => {
        stopped = true;
        clearTimeout(startupTimer);
        clearInterval(intervalTimer);
    };

    if (stopped) {
        cancelTimers();
    } else {
        shutdownSignal.addEventListener("abort", cancelTimers, { once: true });
    }

    return {
        stop: async () => {
            cancelTimers();
            shutdownSignal.removeEventListener("abort", cancelTimers);
            if (inFlight) {
                await inFlight;
            }
        },
    };
}
