import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    createStartServerDbMocks,
    installStartServerCommonWiringMocks,
    installStartServerDbModuleMock,
} from "@/testkit/startServerMocks";
import { createStartServerHarness } from "@/testkit/startServerHarness";

const callOrder: string[] = [];

const startServerDbMocks = createStartServerDbMocks({
    getDbProviderFromEnv: () => "postgres",
});

installStartServerDbModuleMock(startServerDbMocks);
installStartServerCommonWiringMocks();

vi.mock("@/utils/process/shutdown", async () => {
    const actual = await vi.importActual<any>("@/utils/process/shutdown");
    return { ...actual, awaitShutdown: vi.fn(async () => {}) };
});

describe("startServer session auto-archive worker wiring & shutdown ordering", () => {
    const startServerHarness = createStartServerHarness();

    beforeEach(() => {
        callOrder.length = 0;
        startServerDbMocks.reset();
        startServerDbMocks.dbDisconnect.mockImplementation(async () => {
            callOrder.push("db.$disconnect");
        });
        startServerHarness.reset();
    });

    afterEach(() => {
        startServerHarness.restore();
    });

    it("starts the session auto-archive worker on SERVER_ROLE=all and stops it before disconnecting Prisma", async () => {
        startServerHarness.prepareImport({
            SERVER_ROLE: "all",
            REDIS_URL: undefined,
            HAPPY_DB_PROVIDER: "postgres",
            HAPPIER_DB_PROVIDER: "postgres",
            HAPPIER_SERVER_RETENTION__ENABLED: "0",
        });

        const autoArchiveModule = await import("@/app/session/archive/startSessionAutoArchiveWorker");
        const startWorker = vi.mocked(autoArchiveModule.startSessionAutoArchiveWorker);
        const stopWorker = vi.fn(async () => {
            callOrder.push("sessionAutoArchiveWorker.stop");
        });
        startWorker.mockReturnValue({ stop: stopWorker });

        const { startServer } = await import("./startServer");
        const { initiateShutdown } = await import("@/utils/process/shutdown");

        await startServer("full");
        expect(startWorker).toHaveBeenCalledTimes(1);

        await initiateShutdown("test");
        expect(stopWorker).toHaveBeenCalledTimes(1);
        expect(callOrder.indexOf("sessionAutoArchiveWorker.stop")).toBeGreaterThanOrEqual(0);
        expect(callOrder.indexOf("db.$disconnect")).toBeGreaterThan(callOrder.indexOf("sessionAutoArchiveWorker.stop"));
    });
});
