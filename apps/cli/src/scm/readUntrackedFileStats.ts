import { lstat, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';

const UNTRACKED_STATS_MAX_FILES = 512;
const UNTRACKED_STATS_MAX_BYTES = 5_000_000;
const UNTRACKED_STATS_CONCURRENCY = 8;
const UNTRACKED_STATS_CACHE_MAX_ENTRIES = 2_048;

type UntrackedFileStat = Readonly<{ pendingAdded: number; isBinary: boolean }>;

type CachedUntrackedFileStat = Readonly<{
    dev: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
    ino: bigint;
    size: bigint;
    stat: UntrackedFileStat;
}>;

const untrackedStatCache = new Map<string, CachedUntrackedFileStat>();

function setCachedUntrackedFileStat(absolutePath: string, entry: CachedUntrackedFileStat): void {
    untrackedStatCache.delete(absolutePath);
    untrackedStatCache.set(absolutePath, entry);
    while (untrackedStatCache.size > UNTRACKED_STATS_CACHE_MAX_ENTRIES) {
        const oldestKey = untrackedStatCache.keys().next().value;
        if (typeof oldestKey !== 'string') break;
        untrackedStatCache.delete(oldestKey);
    }
}

function measureBufferStats(buffer: Buffer): UntrackedFileStat {
    const isBinary = buffer.includes(0);
    let pendingAdded = 0;
    if (!isBinary && buffer.length > 0) {
        let index = buffer.indexOf(10, 0);
        while (index !== -1) {
            pendingAdded += 1;
            index = buffer.indexOf(10, index + 1);
        }
        if (buffer[buffer.length - 1] !== 10) pendingAdded += 1;
    }
    return { pendingAdded, isBinary };
}

/** Bounded best-effort statistics for paths supplied by the repository backend. */
export async function readUntrackedFileStats(
    repoRoot: string,
    relativePaths: readonly string[],
): Promise<Record<string, { pendingAdded: number; isBinary: boolean }>> {
    const candidates = relativePaths
        .filter((path) => path.length > 0 && path !== '.')
        .slice(0, UNTRACKED_STATS_MAX_FILES);
    if (candidates.length === 0) return {};

    const statsByPath: Record<string, { pendingAdded: number; isBinary: boolean }> = {};
    let nextIndex = 0;

    const worker = async (): Promise<void> => {
        for (;;) {
            const currentIndex = nextIndex;
            nextIndex += 1;
            if (currentIndex >= candidates.length) return;
            const relativePath = candidates[currentIndex]!;
            const absolutePath = join(repoRoot, relativePath);
            try {
                const info = await lstat(absolutePath, { bigint: true });
                const isSymlink = info.isSymbolicLink();
                const isFile = info.isFile();
                // A skipped file has no measured statistics; its size is not binary evidence.
                if ((!isFile && !isSymlink) || info.size > BigInt(UNTRACKED_STATS_MAX_BYTES)) {
                    untrackedStatCache.delete(absolutePath);
                    continue;
                }
                if (isSymlink) {
                    untrackedStatCache.delete(absolutePath);
                    const buffer = await readlink(absolutePath, { encoding: 'buffer' });
                    statsByPath[relativePath] = { ...measureBufferStats(buffer) };
                    continue;
                }
                const cached = untrackedStatCache.get(absolutePath);
                if (
                    cached
                    && cached.dev === info.dev
                    && cached.mtimeNs === info.mtimeNs
                    && cached.ctimeNs === info.ctimeNs
                    && cached.ino === info.ino
                    && cached.size === info.size
                ) {
                    setCachedUntrackedFileStat(absolutePath, cached);
                    statsByPath[relativePath] = { ...cached.stat };
                    continue;
                }
                const buffer = await readFile(absolutePath);
                const measured = measureBufferStats(buffer);
                if (BigInt(buffer.length) === info.size) {
                    setCachedUntrackedFileStat(absolutePath, {
                        dev: info.dev,
                        mtimeNs: info.mtimeNs,
                        ctimeNs: info.ctimeNs,
                        ino: info.ino,
                        size: info.size,
                        stat: measured,
                    });
                } else {
                    untrackedStatCache.delete(absolutePath);
                }
                statsByPath[relativePath] = { ...measured };
            } catch {
                untrackedStatCache.delete(absolutePath);
                // Files can disappear or become unreadable between status and this optional enrichment.
            }
        }
    };

    const workerCount = Math.min(UNTRACKED_STATS_CONCURRENCY, candidates.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return statsByPath;
}
