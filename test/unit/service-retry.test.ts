import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { DebugSession } from "../../src/core/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-dap-adapter.mjs", import.meta.url));

interface ProcessStub {
  pid: number;
  hasExited: boolean;
  stderrTail: string;
  isGroupAlive(): boolean;
  signalGroup(signal: NodeJS.Signals): boolean;
  waitExit(timeoutMs: number): Promise<undefined>;
  child: { stdin: null; stdout: null; stderr: null };
}

describe("service cleanup retry", () => {
  it("waits on the same cleanup task for concurrent terminate and dispose", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-barrier-")));
    await writeFile(join(root, "main.py"), "print(1)\n", "utf8");
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const command = [process.execPath, fixture, "--mode=normal"];
    const factory = (options: ConstructorParameters<typeof DebugSession>[0]): DebugSession => {
      const session = new DebugSession(options);
      const real = session.requestCleanup.bind(session);
      session.requestCleanup = async (reason) => {
        entered.resolve();
        await gate.promise;
        return real(reason);
      };
      return session;
    };
    const service = new DebugService({
      owner: "barrier",
      root,
      agentDir: root,
      trusted: true,
      config: { adapters: { python: { command } } },
      resolver: new AdapterResolver({ env: process.env, pathDirs: [], overrides: { python: { command } } }),
      policy: new DebugPolicy(),
      createSession: factory,
    });
    try {
      const launched = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(launched.status, JSON.stringify(launched)).toBe("ok");
      const first = service.terminate();
      await entered.promise;
      const second = service.terminate();
      const disposing = service.dispose("test");
      const early = await Promise.race([
        Promise.all([second, disposing]).then(() => "done"),
        new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 50)),
      ]);
      expect(early).toBe("waiting");
      gate.resolve();
      const [a, b] = await Promise.all([first, second]);
      await disposing;
      expect(a.status, JSON.stringify(a)).toBe("ok");
      expect(b.status, JSON.stringify(b)).toBe("ok");
      expect(service.session).toBeUndefined();
    } finally {
      gate.resolve();
      await service.terminate();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("shares a failed cleanup result with concurrent waiters", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-barrier-fail-")));
    await writeFile(join(root, "main.py"), "print(1)\n", "utf8");
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let injectFailure = true;
    const command = [process.execPath, fixture, "--mode=normal"];
    const factory = (options: ConstructorParameters<typeof DebugSession>[0]): DebugSession => {
      const session = new DebugSession(options);
      const real = session.requestCleanup.bind(session);
      session.requestCleanup = async (reason) => {
        entered.resolve();
        await gate.promise;
        const result = await real(reason);
        if (injectFailure) {
          injectFailure = false;
          return { ...result, adapter: "failed", residual: ["injected cleanup failure"] };
        }
        return result;
      };
      return session;
    };
    const service = new DebugService({
      owner: "barrier-fail",
      root,
      agentDir: root,
      trusted: true,
      config: { adapters: { python: { command } } },
      resolver: new AdapterResolver({ env: process.env, pathDirs: [], overrides: { python: { command } } }),
      policy: new DebugPolicy(),
      createSession: factory,
    });
    try {
      const launched = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(launched.status, JSON.stringify(launched)).toBe("ok");
      const first = service.terminate();
      await entered.promise;
      const second = service.terminate();
      const early = await Promise.race([
        second.then(() => "done"),
        new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 50)),
      ]);
      expect(early).toBe("waiting");
      gate.resolve();
      const [a, b] = await Promise.all([first, second]);
      expect(a.status).toBe("error");
      expect(a.code).toBe("E_CLEANUP_FAILED");
      expect(b.status).toBe("error");
      expect(b.code).toBe("E_CLEANUP_FAILED");
      expect(service.residueDiagnostic()).toContain("injected cleanup failure");
      const retried = await service.terminate();
      expect(retried.status, JSON.stringify(retried)).toBe("ok");
    } finally {
      gate.resolve();
      await service.terminate();
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("unblocks a new launch after a successful retry", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-retry-")));
    await writeFile(join(root, "main.py"), "print(1)\n", "utf8");
    const realPids: number[] = [];
    let failNext = true;
    const factory = (options: ConstructorParameters<typeof DebugSession>[0]): DebugSession => {
      const session = new DebugSession(options);
      const real = (session as unknown as { processHandle?: { pid: number } }).processHandle;
      if (real !== undefined) realPids.push(real.pid);
      let alive = true;
      const stub: ProcessStub = {
        pid: real?.pid ?? 999_999,
        hasExited: false,
        stderrTail: "",
        isGroupAlive: () => alive,
        signalGroup: () => {
          if (failNext) return false;
          alive = false;
          return true;
        },
        waitExit: async () => undefined,
        child: { stdin: null, stdout: null, stderr: null },
      };
      (session as unknown as { processHandle: ProcessStub }).processHandle = stub;
      return session;
    };
    const service = new DebugService({
      owner: "retry",
      root,
      agentDir: root,
      trusted: true,
      config: { adapters: { python: { command: [process.execPath, fixture, "--mode=normal"] } } },
      resolver: new AdapterResolver({
        env: process.env,
        pathDirs: [],
        overrides: { python: { command: [process.execPath, fixture, "--mode=normal"] } },
      }),
      policy: new DebugPolicy(),
      createSession: factory,
    });
    try {
      const launched = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(launched.status, JSON.stringify(launched)).toBe("ok");
      const failed = await service.terminate();
      expect(failed.status).toBe("error");
      expect(failed.code).toBe("E_CLEANUP_FAILED");

      const blocked = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(blocked.code).toBe("E_CLEANUP_FAILED");

      failNext = false;
      const retried = await service.terminate();
      expect(retried.status, JSON.stringify(retried)).toBe("ok");

      const relaunched = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(relaunched.status, JSON.stringify(relaunched)).toBe("ok");
      const final = await service.terminate();
      expect(final.status, JSON.stringify(final)).toBe("ok");
    } finally {
      for (const pid of realPids) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // 进程可能已经退出。
        }
      }
    }
  }, 30_000);
});
