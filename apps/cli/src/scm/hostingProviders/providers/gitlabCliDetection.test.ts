import { describe, expect, it, vi } from 'vitest';

describe('gitlabCliDetection', () => {
    it('checks glab authentication for the detected provider host', async () => {
        const mod = await import('./gitlabCliDetection').catch(() => null);
        expect(mod).not.toBeNull();
        if (!mod) throw new Error('expected GitLab CLI detection module');

        const runCommand = vi.fn(async () => ({
            success: true,
            stdout: '',
            stderr: '',
            exitCode: 0,
        }));

        await expect(mod.detectGitlabCliAuth({
            providerBaseUrl: 'https://gitlab.company.test',
            runCommand,
        })).resolves.toEqual({
            kind: 'authenticated',
            command: 'glab',
            host: 'gitlab.company.test',
        });

        expect(runCommand).toHaveBeenCalledWith({
            args: ['auth', 'status', '--hostname', 'gitlab.company.test'],
            timeoutMs: expect.any(Number),
        });
    });

    it('caches default glab auth detection across repeated calls unless TTL is 0', async () => {
        vi.resetModules();
        const runCliCommandBestEffort = vi.fn(async () => ({
            ok: true,
            stdout: '',
            stderr: '',
            exitCode: 0,
        }));
        vi.doMock('@/capabilities/cliAuth/shared', () => ({ runCliCommandBestEffort }));

        const prevTtl = process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS;
        delete process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS;
        try {
            const mod = await import('./gitlabCliDetection');
            const first = await mod.detectGitlabCliAuth({ providerBaseUrl: 'https://gitlab.company.test' });
            const second = await mod.detectGitlabCliAuth({ providerBaseUrl: 'https://gitlab.company.test' });
            expect(first).toEqual({ kind: 'authenticated', command: 'glab', host: 'gitlab.company.test' });
            expect(second).toEqual(first);
            expect(runCliCommandBestEffort).toHaveBeenCalledTimes(1);

            process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS = '0';
            await mod.detectGitlabCliAuth({ providerBaseUrl: 'https://gitlab.company.test' });
            expect(runCliCommandBestEffort).toHaveBeenCalledTimes(2);
        } finally {
            if (prevTtl === undefined) {
                delete process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS;
            } else {
                process.env.HAPPIER_SCM_CLI_AUTH_CACHE_TTL_MS = prevTtl;
            }
            vi.doUnmock('@/capabilities/cliAuth/shared');
        }
    });
});
