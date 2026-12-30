import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { establishConnection } from "../../src/adapters/transport.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { DebugSession } from "../../src/core/session.js";
import { createLoopbackListener } from "../../src/platform/socket.js";

const hostile = fileURLToPath(new URL("../fixtures/fake-hostile-adapter.mjs", import.meta.url));
const fixture = fileURLToPath(new URL("../fixtures/fake-dap-adapter.mjs", import.meta.url));

async function readPids(path: string): Promise<number[]> {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killPids(path: string): Promise<void> {
  for (const pid of await readPids(path)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // 进程可能已经退出。
    }
  }
}

describe("adapter startup cleanup", () => {
  it("reaps SIGTERM-ignoring adapters after endpoint timeout before retrying", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-dap-transport-"));
    const pidFile = join(root, "pids.txt");
    try {
      const resolved: ResolvedAdapter = {
        id: "node",
        command: [process.execPath, hostile, "--mode=no-endpoint"],
        source: "config",
      };
      const result = await establishConnection(resolved, {
        cwd: root,
        env: { PI_FAKE_PID_FILE: pidFile },
        endpointTimeoutMs: 1_500,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("E_ADAPTER");
      const pids = await readPids(pidFile);
      expect(pids).toHaveLength(2);
      for (const pid of pids) expect(isAlive(pid), `pid ${pid} still alive`).toBe(false);
    } finally {
      await killPids(pidFile);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reaps SIGTERM-ignoring adapters after endpoint connection failure", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-dap-transport-"));
    const pidFile = join(root, "pids.txt");
    const listener = await createLoopbackListener(0);
    const closedPort = listener.port;
    await listener.close();
    try {
      const resolved: ResolvedAdapter = {
        id: "node",
        command: [process.execPath, hostile, "--mode=bad-endpoint", `--announce=${closedPort}`],
        source: "config",
      };
      const result = await establishConnection(resolved, {
        cwd: root,
        env: { PI_FAKE_PID_FILE: pidFile },
        endpointTimeoutMs: 1_000,
        socketReadyTimeoutMs: 200,
      });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("E_ADAPTER");
      const pids = await readPids(pidFile);
      expect(pids).toHaveLength(2);
      for (const pid of pids) expect(isAlive(pid), `pid ${pid} still alive`).toBe(false);
    } finally {
      await killPids(pidFile);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reaps the adapter when the initialize handshake times out", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-transport-")));
    await writeFile(join(root, "main.py"), "print(1)\n", "utf8");
    const pids: number[] = [];
    const command = [process.execPath, fixture, "--mode=slow-initialize"];
    const service = new DebugService({
      owner: "transport",
      root,
      agentDir: root,
      trusted: true,
      config: { startupTimeoutMs: 200, adapters: { python: { command } } },
      resolver: new AdapterResolver({ env: process.env, pathDirs: [], overrides: { python: { command } } }),
      policy: new DebugPolicy(),
      createSession: (options) => {
        const pid = options.process?.pid;
        if (pid !== undefined) pids.push(pid);
        return new DebugSession(options);
      },
    });
    try {
      const result = await service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      expect(result.status, JSON.stringify(result)).not.toBe("ok");
      expect(service.session).toBeUndefined();
      expect(service.residueDiagnostic()).toBeUndefined();
      expect(pids).toHaveLength(1);
      expect(isAlive(pids[0]!), `pid ${pids[0]} still alive`).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
