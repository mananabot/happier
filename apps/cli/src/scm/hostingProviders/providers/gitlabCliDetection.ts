import { runCliCommandBestEffort } from '@/capabilities/cliAuth/shared';

export type GitlabCliCommandResult = Readonly<{
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number | null;
}>;

export type GitlabCliCommandRunner = (request: Readonly<{
    args: readonly string[];
    timeoutMs: number;
}>) => Promise<GitlabCliCommandResult>;

export type GitlabCliAuthDetectionResult =
    | Readonly<{
        kind: 'authenticated';
        command: 'glab';
        host: string;
    }>
    | Readonly<{
        kind: 'missing-auth';
        command: 'glab';
        host: string;
    }>;

const DEFAULT_GITLAB_CLI_TIMEOUT_MS = 10_000;
const DEFAULT_GITLAB_CLI_AUTH_CACHE_TTL_MS = 60_000;
const MAX_MISSING_AUTH_CACHE_TTL_MS = 5_000;
const MAX_CLI_AUTH_CACHE_ENTRIES = 64;

type CachedGitlabCliAuthEntry = Readonly<{
    result: GitlabCliAuthDetectionResult;
    expiresAt: number;
}>;

const gitlabCliAuthCache = new Map<string, CachedGitlabCliAuthEntry>();
const gitlabCliAuthInFlight = new Map<string, Promise<GitlabCliAuthDetectionResult>>();

function resolveGitlabCliAuthCacheTtlMs(): number {
    const raw = String(process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS ?? '').replaceAll('_', '').trim();
    if (!raw) return DEFAULT_GITLAB_CLI_AUTH_CACHE_TTL_MS;
    if (!/^\d+$/.test(raw)) return DEFAULT_GITLAB_CLI_AUTH_CACHE_TTL_MS;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_GITLAB_CLI_AUTH_CACHE_TTL_MS;
}

function setCachedGitlabCliAuth(cacheKey: string, entry: CachedGitlabCliAuthEntry): void {
    gitlabCliAuthCache.delete(cacheKey);
    gitlabCliAuthCache.set(cacheKey, entry);
    while (gitlabCliAuthCache.size > MAX_CLI_AUTH_CACHE_ENTRIES) {
        const oldestKey = gitlabCliAuthCache.keys().next().value;
        if (typeof oldestKey !== 'string') break;
        gitlabCliAuthCache.delete(oldestKey);
    }
}

function resolveGitlabCliTimeoutMs(): number {
    const parsed = Number(String(process.env.HAPPIER_GITLAB_CLI_TIMEOUT_MS ?? '').replaceAll('_', '').trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : DEFAULT_GITLAB_CLI_TIMEOUT_MS;
}

export function resolveGitlabCliHost(providerBaseUrl: string): string {
    try {
        return new URL(providerBaseUrl).hostname;
    } catch {
        return 'gitlab.com';
    }
}

export const runGitlabCliCommand: GitlabCliCommandRunner = async (request) => {
    const result = await runCliCommandBestEffort({
        resolvedPath: 'glab',
        args: [...request.args],
        timeoutMs: request.timeoutMs,
    });
    return {
        success: result.ok,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
    };
};

export async function detectGitlabCliAuth(input: Readonly<{
    providerBaseUrl: string;
    runCommand?: GitlabCliCommandRunner;
}>): Promise<GitlabCliAuthDetectionResult> {
    const host = resolveGitlabCliHost(input.providerBaseUrl);
    if (input.runCommand) {
        const result = await input.runCommand({
            args: ['auth', 'status', '--hostname', host],
            timeoutMs: resolveGitlabCliTimeoutMs(),
        });
        return result.success
            ? { kind: 'authenticated', command: 'glab', host }
            : { kind: 'missing-auth', command: 'glab', host };
    }

    const cacheTtlMs = resolveGitlabCliAuthCacheTtlMs();
    const cacheKey = host.toLowerCase();
    const now = Date.now();
    if (cacheTtlMs > 0) {
        const cached = gitlabCliAuthCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached.result;
        }
        gitlabCliAuthCache.delete(cacheKey);
        const existingInFlight = gitlabCliAuthInFlight.get(cacheKey);
        if (existingInFlight) {
            return existingInFlight;
        }
    }

    const probe = (async (): Promise<GitlabCliAuthDetectionResult> => {
        const result = await runGitlabCliCommand({
            args: ['auth', 'status', '--hostname', host],
            timeoutMs: resolveGitlabCliTimeoutMs(),
        });
        const detected: GitlabCliAuthDetectionResult = result.success
            ? { kind: 'authenticated', command: 'glab', host }
            : { kind: 'missing-auth', command: 'glab', host };
        if (cacheTtlMs > 0) {
            const effectiveTtlMs = detected.kind === 'authenticated'
                ? cacheTtlMs
                : Math.min(cacheTtlMs, MAX_MISSING_AUTH_CACHE_TTL_MS);
            if (effectiveTtlMs > 0) {
                setCachedGitlabCliAuth(cacheKey, {
                    result: detected,
                    expiresAt: Date.now() + effectiveTtlMs,
                });
            }
        }
        return detected;
    })();

    if (cacheTtlMs > 0) {
        gitlabCliAuthInFlight.set(cacheKey, probe);
        try {
            return await probe;
        } finally {
            if (gitlabCliAuthInFlight.get(cacheKey) === probe) {
                gitlabCliAuthInFlight.delete(cacheKey);
            }
        }
    }
    return probe;
}
