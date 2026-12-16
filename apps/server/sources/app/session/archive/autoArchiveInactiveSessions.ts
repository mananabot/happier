import { didSessionActivityBadgeContributionChange } from "@/app/activity/accountActivityBadge";
import { refreshSessionParticipantBadgePushes } from "@/app/activity/refreshAccountActivityBadgePushes";
import { buildUpdateSessionUpdate, eventRouter } from "@/app/events/eventRouter";
import { activityCache } from "@/app/presence/sessionCache";
import { markSessionParticipantsChanged } from "@/app/session/changeTracking/markSessionParticipantsChanged";
import { writeSessionRuntimeActivityProjectionInTx } from "@/app/session/runtimeActivity/writeProjection";
import { db } from "@/storage/db";
import { inTx } from "@/storage/inTx";
import { getDbProviderFromEnv } from "@/storage/prisma";
import { randomKeyNaked } from "@/utils/keys/randomKeyNaked";
import { warn } from "@/utils/logging/log";

const MAX_TIMER_MS = 2_147_483_647;
const MAX_IDLE_MS = 100 * 365 * 24 * 60 * 60 * 1000;
const MAX_BATCH_SIZE = 200;
const ACCOUNT_PAGE_SIZE = 50;
const MAX_ACCOUNTS_PER_SWEEP = 500;
const MAX_CONSECUTIVE_CANDIDATE_ERRORS = 5;
const ARCHIVE_TX_DEADLINE_MS = 2_000;

export const DEFAULT_SESSION_AUTO_ARCHIVE_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_SESSION_AUTO_ARCHIVE_STARTUP_DELAY_MS = 15_000;
export const DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_BYTES = 32 * 1024;
export const DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_SEQ = 2_000;
export const DEFAULT_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEFAULT_SESSION_AUTO_ARCHIVE_BATCH_SIZE = 25;

export type SessionAutoArchiveSqlDialect = "postgres" | "sqlite" | "mysql";

export type SessionAutoArchivePolicy = Readonly<{
    intervalMs: number;
    startupDelayMs: number;
    bloatedIdleMs: number;
    bloatedBytes: number;
    bloatedSeq: number;
    staleIdleMs: number;
    batchSize: number;
}>;

export type SessionAutoArchiveReason = "bloated" | "stale";

export type SessionAutoArchiveClassification =
    | Readonly<{
        eligible: true;
        reason: SessionAutoArchiveReason;
        cutoff: Date;
        payloadBytes: number;
    }>
    | Readonly<{
        eligible: false;
        payloadBytes: number;
    }>;

export type SessionAutoArchiveSweepResult = Readonly<{
    archivedCount: number;
    archivedBloatedCount: number;
    archivedStaleCount: number;
    archivedPayloadBytes: number;
    archivedSessionIds: readonly string[];
    scannedAccounts: number;
    skippedCount: number;
    errorCount: number;
    hasMore: boolean;
    nextAfterAccountId: string | null;
    aborted: boolean;
}>;

class AutoArchiveSkippedError extends Error {
    constructor() {
        super("Session no longer eligible for auto-archive");
        this.name = "AutoArchiveSkippedError";
    }
}

function parseNonNegativeIntEnv(params: Readonly<{
    env: NodeJS.ProcessEnv;
    primaryKey: string;
    legacyKey: string;
    defaultValue: number;
    min?: number;
    max?: number;
}>): number {
    const primary = params.env[params.primaryKey]?.trim();
    const raw = primary || params.env[params.legacyKey]?.trim() || "";
    if (!raw) return params.defaultValue;
    if (!/^\d+$/.test(raw)) return params.defaultValue;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed)) return params.defaultValue;
    const min = params.min ?? 0;
    if (parsed < min) return params.defaultValue;
    if (params.max !== undefined && parsed > params.max) return params.max;
    return parsed;
}

export function resolveSessionAutoArchivePolicyFromEnv(
    env: NodeJS.ProcessEnv = process.env,
): SessionAutoArchivePolicy {
    return {
        intervalMs: parseNonNegativeIntEnv({
            env,
            primaryKey: "HAPPIER_SESSION_AUTO_ARCHIVE_INTERVAL_MS",
            legacyKey: "HAPPY_SESSION_AUTO_ARCHIVE_INTERVAL_MS",
            defaultValue: DEFAULT_SESSION_AUTO_ARCHIVE_INTERVAL_MS,
            min: 0,
            max: MAX_TIMER_MS,
        }),
        startupDelayMs: parseNonNegativeIntEnv({
            env,
            primaryKey: "HAPPIER_SESSION_AUTO_ARCHIVE_STARTUP_DELAY_MS",
            legacyKey: "HAPPY_SESSION_AUTO_ARCHIVE_STARTUP_DELAY_MS",
            defaultValue: DEFAULT_SESSION_AUTO_ARCHIVE_STARTUP_DELAY_MS,
            min: 0,
            max: MAX_TIMER_MS,
        }),
        bloatedIdleMs: parseNonNegativeIntEnv({
            env,
            primaryKey: "HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS",
            legacyKey: "HAPPY_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS",
            defaultValue: DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_IDLE_MS,
            min: 0,
            max: MAX_IDLE_MS,
        }),
        bloatedBytes: parseNonNegativeIntEnv({
            env,
            primaryKey: "HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_BYTES",
            legacyKey: "HAPPY_SESSION_AUTO_ARCHIVE_BLOATED_BYTES",
            defaultValue: DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_BYTES,
            min: 0,
        }),
        bloatedSeq: parseNonNegativeIntEnv({
            env,
            primaryKey: "HAPPIER_SESSION_AUTO_ARCHIVE_BLOATED_SEQ",
            legacyKey: "HAPPY_SESSION_AUTO_ARCHIVE_BLOATED_SEQ",
            defaultValue: DEFAULT_SESSION_AUTO_ARCHIVE_BLOATED_SEQ,
            min: 0,
        }),
        staleIdleMs: parseNonNegativeIntEnv({
            env,
            primaryKey: "HAPPIER_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS",
            legacyKey: "HAPPY_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS",
            defaultValue: DEFAULT_SESSION_AUTO_ARCHIVE_STALE_IDLE_MS,
            min: 0,
            max: MAX_IDLE_MS,
        }),
        batchSize: parseNonNegativeIntEnv({
            env,
            primaryKey: "HAPPIER_SESSION_AUTO_ARCHIVE_BATCH_SIZE",
            legacyKey: "HAPPY_SESSION_AUTO_ARCHIVE_BATCH_SIZE",
            defaultValue: DEFAULT_SESSION_AUTO_ARCHIVE_BATCH_SIZE,
            min: 1,
            max: MAX_BATCH_SIZE,
        }),
    };
}

function isBloatedTierEnabled(policy: SessionAutoArchivePolicy): boolean {
    return policy.bloatedIdleMs > 0 && (policy.bloatedBytes > 0 || policy.bloatedSeq > 0);
}

function isStaleTierEnabled(policy: SessionAutoArchivePolicy): boolean {
    return policy.staleIdleMs > 0;
}

export function isSessionAutoArchiveEnabled(policy: SessionAutoArchivePolicy): boolean {
    return policy.intervalMs > 0 && (isBloatedTierEnabled(policy) || isStaleTierEnabled(policy));
}

export function measureSessionMetadataAndAgentStateBytes(session: Readonly<{
    metadata: string | null | undefined;
    agentState: string | null | undefined;
}>): number {
    const metadataBytes = session.metadata ? Buffer.byteLength(session.metadata, "utf8") : 0;
    const agentStateBytes = session.agentState ? Buffer.byteLength(session.agentState, "utf8") : 0;
    return metadataBytes + agentStateBytes;
}

export function classifyAutoArchiveCandidate(
    session: Readonly<{
        metadata: string | null | undefined;
        agentState: string | null | undefined;
        seq: number;
        lastActiveAt: Date;
        updatedAt: Date;
    }>,
    policy: SessionAutoArchivePolicy,
    nowMs: number,
): SessionAutoArchiveClassification {
    const payloadBytes = measureSessionMetadataAndAgentStateBytes(session);
    const lastTouchedMs = Math.max(session.lastActiveAt.getTime(), session.updatedAt.getTime());

    if (isBloatedTierEnabled(policy)) {
        const isBloatedByBytes = policy.bloatedBytes > 0 && payloadBytes >= policy.bloatedBytes;
        const isBloatedBySeq = policy.bloatedSeq > 0 && session.seq >= policy.bloatedSeq;
        const bloatedCutoffMs = nowMs - policy.bloatedIdleMs;
        if ((isBloatedByBytes || isBloatedBySeq) && lastTouchedMs < bloatedCutoffMs) {
            return {
                eligible: true,
                reason: "bloated",
                cutoff: new Date(bloatedCutoffMs),
                payloadBytes,
            };
        }
    }

    if (isStaleTierEnabled(policy)) {
        const staleCutoffMs = nowMs - policy.staleIdleMs;
        if (lastTouchedMs < staleCutoffMs) {
            return {
                eligible: true,
                reason: "stale",
                cutoff: new Date(staleCutoffMs),
                payloadBytes,
            };
        }
    }

    return { eligible: false, payloadBytes };
}

function resolveAutoArchiveSqlDialect(env: NodeJS.ProcessEnv = process.env): SessionAutoArchiveSqlDialect {
    const provider = getDbProviderFromEnv(env, "postgres");
    if (provider === "sqlite") return "sqlite";
    if (provider === "mysql") return "mysql";
    return "postgres";
}

function quoteSqlIdentifier(dialect: SessionAutoArchiveSqlDialect, identifier: string): string {
    return dialect === "mysql" ? `\`${identifier}\`` : `"${identifier}"`;
}

export function buildAutoArchiveCandidateIdsSql(params: Readonly<{
    dialect: SessionAutoArchiveSqlDialect;
    accountId: string;
    policy: SessionAutoArchivePolicy;
    now: Date;
    limit: number;
}>): Readonly<{ sql: string; values: unknown[] }> | null {
    const { dialect, accountId, policy, now, limit } = params;
    const bloatedEnabled = isBloatedTierEnabled(policy);
    const staleEnabled = isStaleTierEnabled(policy);
    if (!bloatedEnabled && !staleEnabled) return null;

    const q = (id: string) => quoteSqlIdentifier(dialect, id);
    const values: unknown[] = [];
    const bind = (value: unknown): string => {
        values.push(value);
        return dialect === "postgres" ? `$${values.length}` : "?";
    };
    const bindDate = (date: Date): string => bind(dialect === "sqlite" ? date.getTime() : date);

    const activeFalseLiteral = dialect === "postgres" ? "FALSE" : "0";
    const standingTrueLiteral = dialect === "postgres" ? "TRUE" : "1";

    // On SQLite, unary `+` on `lastActiveAt` and `updatedAt` keeps the planner on
    // `Session_accountId_archivedAt_idx (accountId = ? AND archivedAt IS NULL)` instead of
    // walking all historical archived rows via `Session_accountId_updatedAt_idx`.
    const lastActiveExpr = dialect === "sqlite" ? `+${q("lastActiveAt")}` : q("lastActiveAt");
    const updatedAtExpr = dialect === "sqlite" ? `+${q("updatedAt")}` : q("updatedAt");

    const payloadBytesExpr = dialect === "sqlite"
        ? `(LENGTH(CAST(COALESCE(${q("metadata")}, '') AS BLOB)) + LENGTH(CAST(COALESCE(${q("agentState")}, '') AS BLOB)))`
        : `(OCTET_LENGTH(COALESCE(${q("metadata")}, '')) + OCTET_LENGTH(COALESCE(${q("agentState")}, '')))`;

    // Bind placeholders strictly in SQL text order so positional `?` dialects (sqlite/mysql)
    // and numbered `$n` (postgres) both receive values in exact left-to-right order.
    const accountPlaceholder = bind(accountId);
    const waitingPlaceholder = bind("waiting");

    const tierPredicates: string[] = [];
    if (bloatedEnabled) {
        const bloatedCutoff = new Date(now.getTime() - policy.bloatedIdleMs);
        const lastActiveCutoffPlaceholder = bindDate(bloatedCutoff);
        const updatedAtCutoffPlaceholder = bindDate(bloatedCutoff);
        const bloatChecks: string[] = [];
        if (policy.bloatedBytes > 0) {
            bloatChecks.push(`${payloadBytesExpr} >= ${bind(policy.bloatedBytes)}`);
        }
        if (policy.bloatedSeq > 0) {
            bloatChecks.push(`${q("seq")} >= ${bind(policy.bloatedSeq)}`);
        }
        tierPredicates.push(
            `(${lastActiveExpr} < ${lastActiveCutoffPlaceholder} AND ${updatedAtExpr} < ${updatedAtCutoffPlaceholder} AND (${bloatChecks.join(" OR ")}))`,
        );
    }
    if (staleEnabled) {
        const staleCutoff = new Date(now.getTime() - policy.staleIdleMs);
        const lastActiveCutoffPlaceholder = bindDate(staleCutoff);
        const updatedAtCutoffPlaceholder = bindDate(staleCutoff);
        tierPredicates.push(
            `(${lastActiveExpr} < ${lastActiveCutoffPlaceholder} AND ${updatedAtExpr} < ${updatedAtCutoffPlaceholder})`,
        );
    }

    const nowPlaceholder = bindDate(now);
    const limitPlaceholder = bind(limit);

    // Select IDs only: avoids transferring megabytes of metadata/agentState blobs over N-API
    // during candidate discovery and avoids temp-B-tree sorting on SQLite's single connection.
    const sql = [
        `SELECT ${q("id")}`,
        `FROM ${q("Session")}`,
        `WHERE ${q("accountId")} = ${accountPlaceholder}`,
        `  AND ${q("archivedAt")} IS NULL`,
        `  AND ${q("active")} = ${activeFalseLiteral}`,
        `  AND ${q("pendingCount")} = 0`,
        `  AND ${q("pendingBlockedCount")} = 0`,
        `  AND ${q("pendingPermissionRequestCount")} = 0`,
        `  AND ${q("pendingUserActionRequestCount")} = 0`,
        `  AND (${q("pendingActivationStatus")} IS NULL OR ${q("pendingActivationStatus")} != ${waitingPlaceholder})`,
        `  AND (${tierPredicates.join(" OR ")})`,
        `  AND NOT EXISTS (SELECT 1 FROM ${q("SessionPin")} p WHERE p.${q("sessionId")} = ${q("Session")}.${q("id")})`,
        `  AND NOT EXISTS (SELECT 1 FROM ${q("SessionAttentionStanding")} s WHERE s.${q("sessionId")} = ${q("Session")}.${q("id")} AND (s.${q("standing")} = ${standingTrueLiteral} OR s.${q("remindAt")} > ${nowPlaceholder}))`,
        `LIMIT ${limitPlaceholder}`,
    ].join("\n");

    return { sql, values };
}

async function selectAutoArchiveCandidateIdsForAccount(params: Readonly<{
    accountId: string;
    policy: SessionAutoArchivePolicy;
    now: Date;
    limit: number;
}>): Promise<string[]> {
    const built = buildAutoArchiveCandidateIdsSql({
        dialect: resolveAutoArchiveSqlDialect(),
        accountId: params.accountId,
        policy: params.policy,
        now: params.now,
        limit: params.limit,
    });
    if (!built) return [];
    const rows = await db.$queryRawUnsafe<Array<{ id: unknown }>>(built.sql, ...built.values);
    return rows
        .map((row) => row.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
}

async function archiveCandidateSession(params: Readonly<{
    sessionId: string;
    policy: SessionAutoArchivePolicy;
    now?: Date;
}>): Promise<Readonly<{ archived: true; reason: SessionAutoArchiveReason; payloadBytes: number }> | Readonly<{ archived: false }>> {
    const { sessionId, policy } = params;
    const evaluationNow = params.now ?? new Date();
    const evaluationNowMs = evaluationNow.getTime();

    if (activityCache.isSessionObservedActive(sessionId)) {
        return { archived: false };
    }

    type TxArchiveResult =
        | Readonly<{ archived: false }>
        | Readonly<{
            archived: true;
            reason: SessionAutoArchiveReason;
            payloadBytes: number;
            archivedAt: number;
            participantCursors: Awaited<ReturnType<typeof markSessionParticipantsChanged>>;
            badgeAttentionChanged: boolean;
            runtimeActivityProjection: Record<string, unknown>;
        }>;

    let res: TxArchiveResult;
    try {
        res = await inTx(async (tx): Promise<TxArchiveResult> => {
            const session = await tx.session.findUnique({
                where: { id: sessionId },
                select: {
                    id: true,
                    seq: true,
                    metadata: true,
                    agentState: true,
                    pendingCount: true,
                    pendingBlockedCount: true,
                    lastViewedSessionSeq: true,
                    pendingPermissionRequestCount: true,
                    pendingUserActionRequestCount: true,
                    pendingActivationStatus: true,
                    active: true,
                    archivedAt: true,
                    lastActiveAt: true,
                    updatedAt: true,
                    runtimeActivityState: true,
                    runtimeActivityActiveCount: true,
                    runtimeActivityObservedAt: true,
                    runtimeActivityRevision: true,
                    sessionPins: {
                        take: 1,
                        select: { id: true },
                    },
                    sessionAttentionStandings: {
                        where: {
                            OR: [
                                { standing: true },
                                { remindAt: { gt: evaluationNow } },
                            ],
                        },
                        take: 1,
                        select: { id: true },
                    },
                },
            });

            if (
                !session
                || session.active
                || session.archivedAt !== null
                || session.sessionPins.length > 0
                || session.sessionAttentionStandings.length > 0
                || session.pendingCount > 0
                || session.pendingBlockedCount > 0
                || session.pendingPermissionRequestCount > 0
                || session.pendingUserActionRequestCount > 0
                || session.pendingActivationStatus === "waiting"
            ) {
                return { archived: false };
            }

            const classification = classifyAutoArchiveCandidate(session, policy, evaluationNowMs);
            if (!classification.eligible) {
                return { archived: false };
            }

            const activityResult = await writeSessionRuntimeActivityProjectionInTx({
                tx,
                sessionId,
                completeSnapshot: { state: "unknown", activeCount: 0 },
            });
            if (activityResult.status === "rejected") {
                return { archived: false };
            }

            const archivedAtDate = params.now ?? new Date();
            const updated = await tx.session.updateMany({
                where: {
                    id: sessionId,
                    active: false,
                    archivedAt: null,
                    pendingCount: 0,
                    pendingBlockedCount: 0,
                    pendingPermissionRequestCount: 0,
                    pendingUserActionRequestCount: 0,
                    OR: [
                        { pendingActivationStatus: null },
                        { pendingActivationStatus: { not: "waiting" } },
                    ],
                    lastActiveAt: { lt: classification.cutoff },
                    ...(activityResult.status === "applied"
                        ? {}
                        : { updatedAt: { lt: classification.cutoff } }),
                },
                data: { archivedAt: archivedAtDate },
            });
            if (updated.count !== 1) {
                throw new AutoArchiveSkippedError();
            }

            const [concurrentPin, concurrentStanding] = await Promise.all([
                tx.sessionPin.findFirst({
                    where: { sessionId },
                    select: { id: true },
                }),
                tx.sessionAttentionStanding.findFirst({
                    where: {
                        sessionId,
                        OR: [
                            { standing: true },
                            { remindAt: { gt: evaluationNow } },
                        ],
                    },
                    select: { id: true },
                }),
            ]);
            if (concurrentPin || concurrentStanding) {
                throw new AutoArchiveSkippedError();
            }

            const runtimeActivityProjection = activityResult.status === "applied"
                ? {
                    runtimeActivityState: activityResult.projection.state,
                    runtimeActivityRevision: activityResult.projection.revision,
                    runtimeActivityActiveCount: activityResult.projection.activeCount,
                    runtimeActivityObservedAt: activityResult.projection.observedAt,
                }
                : {};

            const participantCursors = await markSessionParticipantsChanged({ tx, sessionId });
            const archivedAt = archivedAtDate.getTime();
            return {
                archived: true,
                reason: classification.reason,
                payloadBytes: classification.payloadBytes,
                archivedAt,
                participantCursors,
                badgeAttentionChanged: didSessionActivityBadgeContributionChange(session, {
                    ...session,
                    archivedAt: archivedAtDate,
                    ...runtimeActivityProjection,
                }),
                runtimeActivityProjection,
            };
        }, { deadlineAtMs: Date.now() + ARCHIVE_TX_DEADLINE_MS });
    } catch (error) {
        if (error instanceof AutoArchiveSkippedError) {
            return { archived: false };
        }
        throw error;
    }

    if (!res.archived) {
        return { archived: false };
    }

    await refreshSessionParticipantBadgePushes({
        badgeAttentionChanged: res.badgeAttentionChanged,
        participantCursors: res.participantCursors,
    });
    await Promise.all(res.participantCursors.map(async ({ accountId, cursor }) => {
        const payload = buildUpdateSessionUpdate(
            sessionId,
            cursor,
            randomKeyNaked(12),
            undefined,
            undefined,
            { archivedAt: res.archivedAt, ...res.runtimeActivityProjection },
        );
        eventRouter.emitUpdate({
            userId: accountId,
            payload,
            recipientFilter: { type: "all-interested-in-session", sessionId },
        });
    }));

    return {
        archived: true,
        reason: res.reason,
        payloadBytes: res.payloadBytes,
    };
}

export async function autoArchiveInactiveSessionsOnce(params: Readonly<{
    policy: SessionAutoArchivePolicy;
    now?: Date;
    afterAccountId?: string | null;
    shouldContinue?: () => boolean;
}>): Promise<SessionAutoArchiveSweepResult> {
    const shouldContinue = params.shouldContinue ?? (() => true);
    const sweepNow = params.now ?? new Date();
    const enabled = isBloatedTierEnabled(params.policy) || isStaleTierEnabled(params.policy);
    if (!enabled || params.policy.batchSize <= 0) {
        return {
            archivedCount: 0,
            archivedBloatedCount: 0,
            archivedStaleCount: 0,
            archivedPayloadBytes: 0,
            archivedSessionIds: [],
            scannedAccounts: 0,
            skippedCount: 0,
            errorCount: 0,
            hasMore: false,
            nextAfterAccountId: null,
            aborted: false,
        };
    }

    const archivedSessionIds: string[] = [];
    let archivedBloatedCount = 0;
    let archivedStaleCount = 0;
    let archivedPayloadBytes = 0;
    let scannedAccounts = 0;
    let skippedCount = 0;
    let errorCount = 0;
    let consecutiveErrors = 0;
    let hasMore = false;
    let aborted = false;
    let accountCursor: string | null = params.afterAccountId ?? null;
    let nextAfterAccountId: string | null = null;

    outer: while (archivedSessionIds.length < params.policy.batchSize && scannedAccounts < MAX_ACCOUNTS_PER_SWEEP) {
        if (!shouldContinue()) {
            aborted = true;
            break;
        }
        const remainingAccounts = MAX_ACCOUNTS_PER_SWEEP - scannedAccounts;
        const pageLimit = Math.min(ACCOUNT_PAGE_SIZE, remainingAccounts);
        const accounts: ReadonlyArray<{ id: string }> = await db.account.findMany({
            where: accountCursor ? { id: { gt: accountCursor } } : undefined,
            orderBy: { id: "asc" },
            take: pageLimit,
            select: { id: true },
        });
        if (accounts.length === 0) {
            nextAfterAccountId = null;
            break;
        }

        for (let accountIndex = 0; accountIndex < accounts.length; accountIndex += 1) {
            if (!shouldContinue()) {
                aborted = true;
                break outer;
            }
            const account = accounts[accountIndex]!;
            scannedAccounts += 1;

            const remainingBatch = params.policy.batchSize - archivedSessionIds.length;
            const candidateIds = await selectAutoArchiveCandidateIdsForAccount({
                accountId: account.id,
                policy: params.policy,
                now: sweepNow,
                limit: remainingBatch + 1,
            });
            const accountHadOverflow = candidateIds.length > remainingBatch;
            const toProcess = accountHadOverflow ? candidateIds.slice(0, remainingBatch) : candidateIds;
            let archivedForAccount = 0;

            for (const sessionId of toProcess) {
                if (!shouldContinue()) {
                    aborted = true;
                    break outer;
                }
                if (activityCache.isSessionObservedActive(sessionId)) {
                    skippedCount += 1;
                    continue;
                }
                try {
                    const outcome = await archiveCandidateSession({
                        sessionId,
                        policy: params.policy,
                        now: params.now,
                    });
                    consecutiveErrors = 0;
                    if (outcome.archived) {
                        archivedForAccount += 1;
                        archivedSessionIds.push(sessionId);
                        archivedPayloadBytes += outcome.payloadBytes;
                        if (outcome.reason === "bloated") {
                            archivedBloatedCount += 1;
                        } else {
                            archivedStaleCount += 1;
                        }
                        if (archivedSessionIds.length >= params.policy.batchSize) {
                            const hasMoreAccountsAfter = accountIndex < accounts.length - 1 || accounts.length === pageLimit;
                            hasMore = accountHadOverflow || hasMoreAccountsAfter;
                            // If this account made progress and still has overflow candidates, resume before it next sweep;
                            // otherwise advance cursor past this account so other accounts cannot starve.
                            nextAfterAccountId = accountHadOverflow && archivedForAccount > 0 ? accountCursor : account.id;
                            break outer;
                        }
                    } else {
                        skippedCount += 1;
                    }
                } catch (error) {
                    errorCount += 1;
                    skippedCount += 1;
                    consecutiveErrors += 1;
                    warn(
                        {
                            module: "session-auto-archive",
                            event: "session-auto-archive-candidate-failed",
                            sessionId,
                            error: error instanceof Error ? error.message : String(error),
                        },
                        "Failed to auto-archive candidate session; skipping",
                    );
                    if (consecutiveErrors >= MAX_CONSECUTIVE_CANDIDATE_ERRORS) {
                        hasMore = true;
                        nextAfterAccountId = account.id;
                        break outer;
                    }
                }
            }

            if (accountHadOverflow && archivedForAccount > 0) {
                hasMore = true;
            }
            accountCursor = account.id;
            nextAfterAccountId = account.id;
        }

        if (accounts.length < pageLimit) {
            nextAfterAccountId = null;
            break;
        }
        if (scannedAccounts >= MAX_ACCOUNTS_PER_SWEEP) {
            hasMore = true;
            break;
        }
    }

    return {
        archivedCount: archivedSessionIds.length,
        archivedBloatedCount,
        archivedStaleCount,
        archivedPayloadBytes,
        archivedSessionIds,
        scannedAccounts,
        skippedCount,
        errorCount,
        hasMore,
        nextAfterAccountId: hasMore ? nextAfterAccountId : null,
        aborted,
    };
}
