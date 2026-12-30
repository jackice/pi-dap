import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import { establishConnection } from "../../src/adapters/transport.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { DebugSession, type CleanupResult } from "../../src/core/session.js";
import { createLoopbackListener } from "../../src/platform/socket.js";
import { ManagedProcess } from "../../src/platform/process.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-dap-adapter.mjs", import.meta.url));
const hostile = fileURLToPath(new URL("../fixtures/fake-hostile-adapter.mjs", import.meta.url));

async function tempRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-residue-")));
  await writeFile(join(root, "main.py"), "print(1)\n", "utf8");
  return root;
}

async function pidGroups(path: string): Promise<number[]> {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

async function killGroups(path: string): Promise<void> {
  for (const pid of await pidGroups(path)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // 进程组可能已经退出。
    }
  }
}

describe("service residue handling", () => {
  it("records transport cleanup failure and unblocks after terminate retry", async () => {
    const root = await tempRoot();
    const pidFile = join(root, "pids.txt");
    const listener = await createLoopbackListener(0);
    const closedPort = listener.port;
    await listener.close();
    const command = [process.execPath, hostile, "--mode=bad-endpoint", `--announce=${closedPort}`];
    const service = new DebugService({
      owner: "residue-transport",
      root,
      agentDir: root,
      trusted: true,
      config: { adapters: { python: { command, env: { PI_FAKE_PID_FILE: pidFile } } } },
      resolver: new AdapterResolver({ env: process.env, pathDirs: [], overrides: { python: { command } } }),
      policy: new DebugPolicy(),
    });
    const spy = vi.spyOn(ManagedProcess.prototype, "isGroupAlive").mockReturnValue(true);
    try {
      const launched = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(launched.status).toBe("error");
      expect(launched.code).toBe("E_CLEANUP_FAILED");
      expect(service.residueDiagnostic()).toContain("adapter process group");
      const status = await service.status();
      expect(status.state).toBe("cleanup_failed");
      expect(status.code).toBe("E_CLEANUP_FAILED");
      const blocked = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(blocked.code).toBe("E_CLEANUP_FAILED");

      spy.mockRestore();
      const retried = await service.terminate();
      expect(retried.status, JSON.stringify(retried)).toBe("ok");
      expect(service.residueDiagnostic()).toBeUndefined();
      const after = await service.launch({ action: "launch", adapter: "python" });
      expect(after.code).not.toBe("E_CLEANUP_FAILED");
    } finally {
      spy.mockRestore();
      await killGroups(pidFile);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("requires explicit acknowledgement to clear an unconfirmed external detach", async () => {
    const root = await tempRoot();
    const service = new DebugService({
      owner: "residue-external",
      root,
      agentDir: root,
      trusted: true,
      config: {},
      resolver: new AdapterResolver({ env: process.env, pathDirs: [] }),
      policy: new DebugPolicy(),
    });
    const cleanup: CleanupResult = {
      session: "released",
      adapter: "released",
      target: "unknown",
      residual: ["external target disconnect failed: refused"],
    };
    const retryCleanup = vi.fn(async () => cleanup);
    const dispose = vi.fn();
    const fakeSession = {
      sessionId: "external-1",
      descriptor: { id: "python" },
      externalTarget: true,
      retryCleanup,
      dispose,
    } as unknown as DebugSession;
    const internal = service as unknown as { residueValue?: unknown; residueSession?: unknown };
    internal.residueValue = { sessionId: "external-1", adapter: "python", state: "cleanup_failed", result: cleanup };
    internal.residueSession = fakeSession;
    try {
      const blocked = await service.terminate();
      expect(blocked.status).toBe("error");
      expect(blocked.code).toBe("E_CLEANUP_FAILED");
      expect(blocked.warnings?.join(" ")).toContain("acknowledge_detach");
      expect(retryCleanup).not.toHaveBeenCalled();

      const recovered = await service.terminate(true);
      expect(recovered.status, JSON.stringify(recovered)).toBe("ok");
      expect(recovered.data?.target).toBe("unknown");
      expect(service.residueDiagnostic()).toBeUndefined();
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("merges JDT LS dispose failure into active cleanup residue and retries", async () => {
    const root = await tempRoot();
    const resolved: ResolvedAdapter = {
      id: "python",
      command: [process.execPath, fixture, "--mode=normal"],
      source: "config",
    };
    const connection = await establishConnection(resolved, { cwd: root });
    if (!connection.ok) throw new Error(connection.message);
    const session = new DebugSession({
      identity: { owner: "active-jdtls", id: "active-jdtls", generation: 1, root },
      adapter: resolved,
      descriptor: adapterFor("python"),
      client: connection.connection.client,
      ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
      startupTimeoutMs: 10_000,
    });
    const service = new DebugService({
      owner: "active-jdtls",
      root,
      agentDir: root,
      trusted: true,
      config: {},
      resolver: new AdapterResolver({ env: process.env, pathDirs: [] }),
      policy: new DebugPolicy(),
    });
    const launched = await session.startLaunch({
      program: join(root, "main.py"),
      args: [],
      cwd: root,
      stopOnEntry: true,
      breakpoints: {},
    });
    expect(launched.status, JSON.stringify(launched)).toBe("ok");
    let disposeCalls = 0;
    const install = service as unknown as {
      install(
        target: DebugSession,
        adapter: ResolvedAdapter,
        generation: number,
        dispose: () => Promise<{ clean: boolean; residual: string[] }>,
      ): void;
    };
    install.install(session, resolved, 1, async () => {
      disposeCalls += 1;
      if (disposeCalls === 1) return { clean: false, residual: ["JDT LS process group 999 still alive"] };
      return { clean: true, residual: [] };
    });
    try {
      const first = await service.terminate();
      expect(first.status).toBe("error");
      expect(first.code).toBe("E_CLEANUP_FAILED");
      expect(service.residueDiagnostic()).toContain("JDT LS process group 999 still alive");
      expect(disposeCalls).toBe(1);
      const retried = await service.terminate();
      expect(retried.status, JSON.stringify(retried)).toBe("ok");
      expect(service.residueDiagnostic()).toBeUndefined();
      expect(disposeCalls).toBe(2);
    } finally {
      await service.terminate();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("retains the failed startup session and retries cleanup through terminate", async () => {
    const root = await tempRoot();
    const failure: CleanupResult = {
      session: "released",
      adapter: "failed",
      target: "unknown",
      residual: ["adapter process group 999 still alive"],
    };
    const success: CleanupResult = { session: "released", adapter: "released", target: "exited", residual: [] };
    let firstCleanup = true;
    const command = [process.execPath, fixture, "--mode=normal"];
    const service = new DebugService({
      owner: "residue-handshake",
      root,
      agentDir: root,
      trusted: true,
      config: { startupTimeoutMs: 5_000, adapters: { python: { command } } },
      resolver: new AdapterResolver({ env: process.env, pathDirs: [], overrides: { python: { command } } }),
      policy: new DebugPolicy(),
      createSession: (options) => {
        const session = new DebugSession(options);
        session.startLaunch = async () => ({ status: "error", state: "failed", code: "E_HANDSHAKE", warnings: ["startup failed"] });
        const realCleanup = session.requestCleanup.bind(session);
        session.requestCleanup = async (reason) => {
          await realCleanup(reason);
          if (firstCleanup) {
            firstCleanup = false;
            return failure;
          }
          return success;
        };
        session.retryCleanup = async () => success;
        return session;
      },
    });
    try {
      const launched = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(launched.code, JSON.stringify(launched)).toBe("E_CLEANUP_FAILED");
      expect(service.residueDiagnostic()).toContain("still alive");
      const blocked = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(blocked.code).toBe("E_CLEANUP_FAILED");

      const retried = await service.terminate();
      expect(retried.status, JSON.stringify(retried)).toBe("ok");
      expect(service.residueDiagnostic()).toBeUndefined();
    } finally {
      await service.terminate();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
