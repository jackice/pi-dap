import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { DebugSession } from "../../src/core/session.js";
import { readProcessIdentity } from "../../src/platform/process.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-dap-adapter.mjs", import.meta.url));

async function makeRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-cancel-")));
  await writeFile(join(root, "main.py"), "print(1)\n", "utf8");
  return root;
}

function makeService(root: string, pids: number[], log: string, extra: Partial<DapConfig> = {}): DebugService {
  const command = [process.execPath, fixture, "--mode=slow-initialize"];
  const config: DapConfig = {
    startupTimeoutMs: 10_000,
    adapters: { python: { command, env: { PI_FAKE_REQUEST_LOG: log } } },
    ...extra,
  };
  return new DebugService({
    owner: "cancel",
    root,
    agentDir: root,
    trusted: true,
    config,
    resolver: new AdapterResolver({ env: process.env, pathDirs: [], overrides: { python: { command } } }),
    policy: new DebugPolicy(),
    createSession: (options) => {
      const pid = options.process?.pid;
      if (pid !== undefined) pids.push(pid);
      return new DebugSession(options);
    },
  });
}

async function logCommands(path: string): Promise<string[]> {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => (JSON.parse(line) as { command?: string }).command ?? "");
  } catch {
    return [];
  }
}

async function waitForCommand(path: string, command: string, count = 1): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const commands = await logCommands(path);
    if (commands.filter((entry) => entry === command).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`command ${command} was not observed`);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function attachConfig(root: string): Promise<Partial<DapConfig>> {
  const identity = await readProcessIdentity(process.pid);
  if (identity === undefined) throw new Error("cannot read current process identity");
  return {
    profiles: {
      target: {
        request: "attach",
        adapter: "python",
        host: "127.0.0.1",
        port: 5678,
        listen: true,
        targetIdentity: identity,
        connectionRef: "ref",
      },
    },
    preauthorizations: [
      {
        action: "attach",
        workspaceRoot: root,
        profile: "target",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        targetIdentity: identity,
        connectionRef: "ref",
      },
    ],
  };
}

describe("DebugService cancellation", () => {
  it("returns cancelled before spawning when the launch signal is already aborted", async () => {
    const root = await makeRoot();
    const pids: number[] = [];
    const log = join(root, "requests.log");
    const service = makeService(root, pids, log);
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await service.launch(
        { action: "launch", adapter: "python", program: join(root, "main.py") },
        controller.signal,
      );
      expect(result.status).toBe("cancelled");
      expect(result.code).toBe("E_CANCELLED");
      expect(result.state).toBe("terminated");
      expect(pids).toEqual([]);
      expect(service.session).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cancels a launch during handshake and reaps the adapter", async () => {
    const root = await makeRoot();
    const pids: number[] = [];
    const log = join(root, "requests.log");
    const service = makeService(root, pids, log);
    try {
      const controller = new AbortController();
      const pending = service.launch(
        { action: "launch", adapter: "python", program: join(root, "main.py") },
        controller.signal,
      );
      await waitForCommand(log, "initialize");
      controller.abort();
      const result = await pending;
      expect(result.status).toBe("cancelled");
      expect(result.code).toBe("E_CANCELLED");
      expect(result.state).toBe("terminated");
      expect(service.session).toBeUndefined();
      expect(service.residueDiagnostic()).toBeUndefined();
      expect(pids).toHaveLength(1);
      expect(isAlive(pids[0]!), `pid ${pids[0]} still alive`).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cancels an external attach during handshake without signalling the target", async () => {
    const root = await makeRoot();
    const pids: number[] = [];
    const log = join(root, "requests.log");
    const service = makeService(root, pids, log, await attachConfig(root));
    try {
      const controller = new AbortController();
      const pending = service.attach(
        { action: "attach", profile: "target" },
        { mode: "preauthorized" },
        controller.signal,
      );
      await waitForCommand(log, "initialize");
      controller.abort();
      const result = await pending;
      expect(result.status).toBe("cancelled");
      expect(result.code).toBe("E_CANCELLED");
      expect(result.state).toBe("terminated");
      expect(service.session).toBeUndefined();
      expect(service.residueDiagnostic()).toBeUndefined();
      expect(pids).toHaveLength(1);
      expect(isAlive(pids[0]!), `pid ${pids[0]} still alive`).toBe(false);
      const commands = await logCommands(log);
      expect(commands).not.toContain("terminate");
      expect(commands).toContain("disconnect");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("aborts an in-flight launch when terminate is requested", async () => {
    const root = await makeRoot();
    const pids: number[] = [];
    const log = join(root, "requests.log");
    const service = makeService(root, pids, log);
    try {
      const launching = service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      await waitForCommand(log, "initialize");
      const terminated = await service.terminate();
      expect(terminated.status, JSON.stringify(terminated)).toBe("ok");
      expect(terminated.data?.adapter).toBe("released");
      const launched = await launching;
      expect(launched.status).toBe("cancelled");
      expect(launched.code).toBe("E_CANCELLED");
      expect(service.session).toBeUndefined();
      expect(service.residueDiagnostic()).toBeUndefined();
      expect(pids).toHaveLength(1);
      expect(isAlive(pids[0]!), `pid ${pids[0]} still alive`).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("aborts an in-flight launch when dispose is requested", async () => {
    const root = await makeRoot();
    const pids: number[] = [];
    const log = join(root, "requests.log");
    const service = makeService(root, pids, log);
    try {
      const launching = service.launch({ action: "launch", adapter: "python", program: join(root, "main.py") });
      await waitForCommand(log, "initialize");
      await service.dispose("test dispose");
      const launched = await launching;
      expect(launched.status).toBe("cancelled");
      expect(service.session).toBeUndefined();
      expect(service.isDisposed).toBe(true);
      expect(service.residueDiagnostic()).toBeUndefined();
      expect(pids).toHaveLength(1);
      expect(isAlive(pids[0]!), `pid ${pids[0]} still alive`).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
