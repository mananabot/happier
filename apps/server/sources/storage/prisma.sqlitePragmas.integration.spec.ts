import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderPrismaCompatibleSqliteDatabaseUrl } from "@happier-dev/cli-common/firstPartyRuntime";
import { afterEach, describe, expect, it } from "vitest";

import { db, prismaRuntime, resolveSqliteRuntimePragmasFromEnv, resolveSqliteStartupDiagnosticsFromEnv } from "@/storage/db";
import { createLightSqliteHarness, type LightSqliteHarness } from "@/testkit/lightSqliteHarness";
import { resolveSqliteDatabaseFilePath } from "@/flavors/light/sqliteMigrations";

describe("storage/prisma sqlite pragmas", () => {
    let harness: LightSqliteHarness | null = null;

    afterEach(async () => {
        if (harness) {
            await harness.close();
            harness = null;
        }
    });

    it("uses the active generated client's JSON null values for writes and filters", async () => {
        harness = await createLightSqliteHarness({ tempDirPrefix: "happier-sqlite-json-null-" });
        const account = await db.account.create({ data: { publicKey: null, encryptionMode: "plain" } });
        const row = await db.providerAccountUsageRecord.create({ data: {
            accountId: account.id, recordId: "null-runtime-contract", providerId: "codex",
            accountSubjectId: "null-runtime-account", subjectKind: "account", quotaScope: "account", quotaScopeIdKey: "",
            recordKeyJson: {}, payloadMode: "plain_json_v1", status: "ok", metadata: { present: true },
        } });
        await db.providerAccountUsageRecord.update({ where: { id: row.id }, data: { metadata: prismaRuntime.DbNull } });
        expect(await db.providerAccountUsageRecord.count({ where: { id: row.id, metadata: { equals: prismaRuntime.DbNull } } })).toBe(1);
        expect(await db.$queryRawUnsafe<Array<{ metadata: unknown }>>('SELECT metadata FROM "ProviderAccountUsageRecord" WHERE id = ?', row.id))
            .toEqual([{ metadata: null }]);
    });

    it("configures WAL and URL busy_timeout for sqlite connections (stack stability)", async () => {
        harness = await createLightSqliteHarness({
            tempDirPrefix: "happier-sqlite-pragmas-",
            initAuth: false,
            initEncrypt: false,
            initFiles: false,
        });

        const [{ journal_mode: journalMode }] = await db.$queryRawUnsafe<Array<{ journal_mode: string }>>(
            "SELECT journal_mode FROM pragma_journal_mode;",
        );
        const [{ synchronous }] = await db.$queryRawUnsafe<Array<{ synchronous: number | bigint }>>(
            "SELECT synchronous FROM pragma_synchronous;",
        );
        const [{ timeout }] = await db.$queryRawUnsafe<Array<{ timeout: number | bigint }>>(
            "SELECT timeout FROM pragma_busy_timeout;",
        );
        const [{ journal_size_limit: journalSizeLimit }] = await db.$queryRawUnsafe<
            Array<{ journal_size_limit: number | bigint }>
        >("SELECT journal_size_limit FROM pragma_journal_size_limit;");
        const [{ cache_size: cacheSize }] = await db.$queryRawUnsafe<
            Array<{ cache_size: number | bigint }>
        >("SELECT cache_size FROM pragma_cache_size;");
        const [{ temp_store: tempStore }] = await db.$queryRawUnsafe<
            Array<{ temp_store: number | bigint }>
        >("SELECT temp_store FROM pragma_temp_store;");
        const timeoutRows = await Promise.all(
            Array.from({ length: 16 }, () =>
                db.$queryRawUnsafe<Array<{ timeout: number | bigint }>>("SELECT timeout FROM pragma_busy_timeout;"),
            ),
        );

        expect(journalMode.toLowerCase()).toBe("wal");
        expect(Number(synchronous)).toBe(1); // NORMAL
        expect(Number(timeout)).toBe(30000);
        expect(Number(journalSizeLimit)).toBe(64 * 1024 * 1024);
        expect(Number(cacheSize)).toBe(-65536);
        expect(Number(tempStore)).toBe(2); // MEMORY
        expect(timeoutRows.flat().map((row) => Number(row.timeout))).toEqual(Array.from({ length: 16 }, () => 30000));
    });

    it("accepts cache_size and temp_store env overrides and rejects invalid values", () => {
        expect(resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_CACHE_SIZE_KIB: "-131072",
            HAPPIER_SQLITE_TEMP_STORE: "file",
        })).toMatchObject({
            cacheSizeKiB: -131072,
            tempStore: "FILE",
        });
        expect(Object.is(resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_CACHE_SIZE_KIB: "-0",
        }).cacheSizeKiB, 0)).toBe(true);
        expect(() => resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_CACHE_SIZE_KIB: "65536",
        })).toThrow(/HAPPIER_SQLITE_CACHE_SIZE_KIB/);
        expect(() => resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_CACHE_SIZE_KIB: "-3000000000",
        })).toThrow(/HAPPIER_SQLITE_CACHE_SIZE_KIB/);
        expect(() => resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_CACHE_SIZE_KIB: "64mb",
        })).toThrow(/HAPPIER_SQLITE_CACHE_SIZE_KIB/);
        expect(() => resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_TEMP_STORE: "DISK",
        })).toThrow(/HAPPIER_SQLITE_TEMP_STORE/);
    });

    it("accepts negative journal_size_limit values as SQLite no-limit opt-out", () => {
        expect(resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_JOURNAL_SIZE_LIMIT_BYTES: "-1",
        }).journalSizeLimitBytes).toBe(-1);
    });

    it("treats zero journal_size_limit as an explicit minimum-size limit", () => {
        expect(resolveSqliteRuntimePragmasFromEnv({
            HAPPIER_SQLITE_JOURNAL_SIZE_LIMIT_BYTES: "0",
        }).journalSizeLimitBytes).toBe(0);
    });

    it.each(["space here", "hash#here", "percent%20here"])("opens the same native database path for migration and Prisma (%s)", async (segment) => {
        const baseDir = await mkdtemp(join(tmpdir(), `happier-${segment}-single-connection-`));
        const originalDatabaseUrl = process.env.DATABASE_URL;
        try {
            const databaseUrl = renderPrismaCompatibleSqliteDatabaseUrl({
                dbPath: join(baseDir, "test.sqlite"),
                platform: process.platform,
                sqlite: { connectionLimit: 1 },
            });
            process.env.DATABASE_URL = databaseUrl;
            const { PrismaClient } = await import("../../generated/sqlite-client/index.js");
            const client = new PrismaClient();
            try {
                expect(resolveSqliteDatabaseFilePath(databaseUrl)).toBe(join(baseDir, "test.sqlite"));
                expect(resolveSqliteStartupDiagnosticsFromEnv({ DATABASE_URL: databaseUrl }).databaseUrlConnectionLimit).toBe(1);
                await client.$queryRawUnsafe("PRAGMA synchronous=NORMAL;");
                const synchronousRows = await Promise.all(
                    Array.from({ length: 16 }, () =>
                        client.$queryRawUnsafe<Array<{ synchronous: number | bigint }>>("SELECT synchronous FROM pragma_synchronous;"),
                    ),
                );

                expect(synchronousRows.flat().map((row) => Number(row.synchronous))).toEqual(Array.from({ length: 16 }, () => 1));
                expect((await stat(join(baseDir, "test.sqlite"))).isFile()).toBe(true);
            } finally {
                await client.$disconnect();
            }
        } finally {
            if (typeof originalDatabaseUrl === "string") {
                process.env.DATABASE_URL = originalDatabaseUrl;
            } else {
                delete process.env.DATABASE_URL;
            }
            await rm(baseDir, { recursive: true, force: true });
        }
    });

    it("reports sanitized sqlite startup diagnostics", () => {
        const diagnostics = resolveSqliteStartupDiagnosticsFromEnv({
            DATABASE_URL: "file:/tmp/happier-secret-path/test.sqlite?socket_timeout=45&connection_limit=1&pool_timeout=60",
            HAPPIER_SQLITE_BUSY_TIMEOUT_MS: "45000",
            HAPPIER_SQLITE_JOURNAL_MODE: "DELETE",
            HAPPIER_SQLITE_SYNCHRONOUS: "FULL",
        });

        expect(diagnostics).toEqual({
            provider: "sqlite",
            journalMode: "DELETE",
            synchronous: "FULL",
            busyTimeoutMs: 45000,
            journalSizeLimitBytes: 64 * 1024 * 1024,
            cacheSizeKiB: -65536,
            tempStore: "MEMORY",
            databaseUrlSocketTimeoutSeconds: 45,
            databaseUrlConnectionLimit: 1,
            databaseUrlConnectionLimitStatus: "configured",
            databaseUrlPoolAcquisitionTimeoutStatus: "unbounded",
            ignoredDatabaseUrlQueryParameters: ["pool_timeout"],
        });
        expect(JSON.stringify(diagnostics)).not.toContain("happier-secret-path");
    });

    it("flags explicit sqlite URLs without a connection limit in startup diagnostics", () => {
        expect(
            resolveSqliteStartupDiagnosticsFromEnv({
                DATABASE_URL: "file:/tmp/happier-secret-path/test.sqlite?socket_timeout=30",
            }),
        ).toEqual(
            expect.objectContaining({
                provider: "sqlite",
                databaseUrlSocketTimeoutSeconds: 30,
                databaseUrlConnectionLimit: null,
                databaseUrlConnectionLimitStatus: "missing",
            }),
        );
    });
});
