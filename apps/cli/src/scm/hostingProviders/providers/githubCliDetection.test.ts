import { describe, expect, it, vi } from 'vitest';

describe('githubCliDetection', () => {
    it('reports authenticated GitHub CLI when auth status succeeds for the provider host', async () => {
        const mod = await import('./githubCliDetection').catch(() => null);
        expect(mod).not.toBeNull();
        if (!mod) throw new Error('expected GitHub CLI detection module');

        const runCommand = vi.fn(async () => ({
            success: true,
            stdout: 'Logged in to github.com account octocat\n',
            stderr: '',
            exitCode: 0,
        }));

        await expect(mod.detectGithubCliAuth({
            providerBaseUrl: 'https://github.com',
            runCommand,
        })).resolves.toEqual({
            kind: 'authenticated',
            command: 'gh',
            host: 'github.com',
        });
    });

    it('reports missing GitHub CLI auth when auth status fails', async () => {
        const mod = await import('./githubCliDetection').catch(() => null);
        expect(mod).not.toBeNull();
        if (!mod) throw new Error('expected GitHub CLI detection module');

        const runCommand = vi.fn(async () => ({
            success: false,
            stdout: '',
            stderr: 'not logged in\n',
            exitCode: 1,
        }));

        await expect(mod.detectGithubCliAuth({
            providerBaseUrl: 'https://github.com',
            runCommand,
        })).resolves.toEqual({
            kind: 'missing-auth',
            command: 'gh',
            host: 'github.com',
        });
    });

    it('runs GitHub CLI commands through the managed gh binary when it is installed', async () => {
        vi.resetModules();
        const runCliCommandBestEffort = vi.fn(async () => ({
            ok: true,
            stdout: 'ok\n',
            stderr: '',
            exitCode: 0,
        }));
        vi.doMock('@/capabilities/cliAuth/shared', () => ({ runCliCommandBestEffort }));
        vi.doMock('@/capabilities/deps/gh', () => ({
            resolveGithubCliCommandPath: () => '/managed/tools/gh/current/bin/gh',
        }));

        const mod = await import('./githubCliDetection');
        await expect(mod.runGithubCliCommand({ args: ['auth', 'status'], timeoutMs: 1000 })).resolves.toMatchObject({
            success: true,
            stdout: 'ok\n',
        });

        expect(runCliCommandBestEffort).toHaveBeenCalledWith({
            resolvedPath: '/managed/tools/gh/current/bin/gh',
            args: ['auth', 'status'],
            timeoutMs: 1000,
        });
    });

    it('caches default gh auth detection and coalesces concurrent probes unless TTL is 0', async () => {
        vi.resetModules();
        const runCliCommandBestEffort = vi.fn(async () => ({
            ok: true,
            stdout: 'Logged in to github.com\n',
            stderr: '',
            exitCode: 0,
        }));
        vi.doMock('@/capabilities/cliAuth/shared', () => ({ runCliCommandBestEffort }));
        vi.doMock('@/capabilities/deps/gh', () => ({
            resolveGithubCliCommandPath: () => '/managed/tools/gh/current/bin/gh',
        }));

        const prevTtl = process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS;
        delete process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS;
        try {
            const mod = await import('./githubCliDetection');
            const [first, second] = await Promise.all([
                mod.detectGithubCliAuth({ providerBaseUrl: 'https://github.com' }),
                mod.detectGithubCliAuth({ providerBaseUrl: 'https://github.com' }),
            ]);
            const third = await mod.detectGithubCliAuth({ providerBaseUrl: 'https://github.com' });
            expect(first).toEqual({ kind: 'authenticated', command: 'gh', host: 'github.com' });
            expect(second).toEqual(first);
            expect(third).toEqual(first);
            expect(runCliCommandBestEffort).toHaveBeenCalledTimes(1);

            process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS = '0';
            await mod.detectGithubCliAuth({ providerBaseUrl: 'https://github.com' });
            expect(runCliCommandBestEffort).toHaveBeenCalledTimes(2);
        } finally {
            if (prevTtl === undefined) {
                delete process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS;
            } else {
                process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS = prevTtl;
            }
            vi.doUnmock('@/capabilities/cliAuth/shared');
            vi.doUnmock('@/capabilities/deps/gh');
        }
    });
});
