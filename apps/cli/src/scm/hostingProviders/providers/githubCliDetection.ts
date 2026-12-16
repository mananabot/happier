import { runCliCommandBestEffort } from '@/capabilities/cliAuth/shared';
import { resolveGithubCliCommandPath } from '@/capabilities/deps/gh';

export type GithubCliCommandResult = Readonly<{
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number | null;
}>;

export type GithubCliCommandRunner = (request: Readonly<{
    args: readonly string[];
    timeoutMs: number;
}>) => Promise<GithubCliCommandResult>;

export type GithubCliAuthDetectionResult =
    | Readonly<{
        kind: 'authenticated';
        command: 'gh';
        host: string;
    }>
    | Readonly<{
        kind: 'missing-auth';
        command: 'gh';
        host: string;
    }>;

const DEFAULT_GITHUB_CLI_TIMEOUT_MS = 10_000;
const DEFAULT_GITHUB_CLI_AUTH_CACHE_TTL_MS = 60_000;
const MAX_MISSING_AUTH_CACHE_TTL_MS = 5_000;
const MAX_CLI_AUTH_CACHE_ENTRIES = 64;

type CachedGithubCliAuthEntry = Readonly<{
    result: GithubCliAuthDetectionResult;
    expiresAt: number;
}>;

const githubCliAuthCache = new Map<string, CachedGithubCliAuthEntry>();
const githubCliAuthInFlight = new Map<string, Promise<GithubCliAuthDetectionResult>>();

function resolveGithubCliAuthCacheTtlMs(): number {
    const raw = String(process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS ?? '').replaceAll('_', '').trim();
    if (!raw) return DEFAULT_GITHUB_CLI_AUTH_CACHE_TTL_MS;
    if (!/^\d+$/.test(raw)) return DEFAULT_GITHUB_CLI_AUTH_CACHE_TTL_MS;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : DEFAULT_GITHUB_CLI_AUTH_CACHE_TTL_MS;
}

function setCachedGithubCliAuth(cacheKey: string, entry: CachedGithubCliAuthEntry): void {
    githubCliAuthCache.delete(cacheKey);
    githubCliAuthCache.set(cacheKey, entry);
    while (githubCliAuthCache.size > MAX_CLI_AUTH_CACHE_ENTRIES) {
        const oldestKey = githubCliAuthCache.keys().next().value;
        if (typeof oldestKey !== 'string') break;
        githubCliAuthCache.delete(oldestKey);
    }
}

function resolveGithubCliTimeoutMs(): number {
    const parsed = Number(String(process.env.HAPPIER_GITHUB_CLI_TIMEOUT_MS ?? '').replaceAll('_', '').trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : DEFAULT_GITHUB_CLI_TIMEOUT_MS;
}

export function resolveGithubCliHost(providerBaseUrl: string): string {
    try {
        return new URL(providerBaseUrl).hostname;
    } catch {
        return 'github.com';
    }
}

export const runGithubCliCommand: GithubCliCommandRunner = async (request) => {
    const result = await runCliCommandBestEffort({
        resolvedPath: resolveGithubCliCommandPath(),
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

export async function detectGithubCliAuth(input: Readonly<{
    providerBaseUrl: string;
    runCommand?: GithubCliCommandRunner;
}>): Promise<GithubCliAuthDetectionResult> {
    const host = resolveGithubCliHost(input.providerBaseUrl);
    if (input.runCommand) {
        const result = await input.runCommand({
            args: ['auth', 'status', '--hostname', host],
            timeoutMs: resolveGithubCliTimeoutMs(),
        });
        return result.success
            ? { kind: 'authenticated', command: 'gh', host }
            : { kind: 'missing-auth', command: 'gh', host };
    }

    const cacheTtlMs = resolveGithubCliAuthCacheTtlMs();
    const resolvedPath = resolveGithubCliCommandPath();
    const cacheKey = `${resolvedPath}\0${host.toLowerCase()}`;
    const now = Date.now();
    if (cacheTtlMs > 0) {
        const cached = githubCliAuthCache.get(cacheKey);
        if (cached && cached.expiresAt > now) {
            return cached.result;
        }
        githubCliAuthCache.delete(cacheKey);
        const existingInFlight = githubCliAuthInFlight.get(cacheKey);
        if (existingInFlight) {
            return existingInFlight;
        }
    }

    const probe = (async (): Promise<GithubCliAuthDetectionResult> => {
        const result = await runCliCommandBestEffort({
            resolvedPath,
            args: ['auth', 'status', '--hostname', host],
            timeoutMs: resolveGithubCliTimeoutMs(),
        });
        const detected: GithubCliAuthDetectionResult = result.ok
            ? { kind: 'authenticated', command: 'gh', host }
            : { kind: 'missing-auth', command: 'gh', host };
        if (cacheTtlMs > 0) {
            const effectiveTtlMs = detected.kind === 'authenticated'
                ? cacheTtlMs
                : Math.min(cacheTtlMs, MAX_MISSING_AUTH_CACHE_TTL_MS);
            if (effectiveTtlMs > 0) {
                setCachedGithubCliAuth(cacheKey, {
                    result: detected,
                    expiresAt: Date.now() + effectiveTtlMs,
                });
            }
        }
        return detected;
    })();

    if (cacheTtlMs > 0) {
        githubCliAuthInFlight.set(cacheKey, probe);
        try {
            return await probe;
        } finally {
            if (githubCliAuthInFlight.get(cacheKey) === probe) {
                githubCliAuthInFlight.delete(cacheKey);
            }
        }
    }
    return probe;
}
