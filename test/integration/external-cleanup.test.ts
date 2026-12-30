import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { establishConnection } from "../../src/adapters/transport.js";
import { DebugSession } from "../../src/core/session.js";

const fake = fileURLToPath(new URL("../fixtures/fake-dap-adapter.mjs", import.meta.url));
const multi = fileURLToPath(new URL("../fixtures/fake-multi-adapter.mjs", import.meta.url));

interface LoggedRequest {
  command: string;
  arguments?: Record<string, unknown>;
}

async function readLog(path: string): Promise<LoggedRequest[]> {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as LoggedRequest);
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

function assertExternalShutdown(entries: LoggedRequest[]): void {
  expect(entries.some((entry) => entry.command === "terminate")).toBe(false);
  const disconnects = entries.filter((entry) => entry.command === "disconnect");
  expect(disconnects.length).toBeGreaterThan(0);
  for (const entry of disconnects) {
    expect(entry.arguments?.terminateDebuggee, JSON.stringify(entry)).toBe(false);
  }
}

describe("external attach cleanup", () => {
  it("never signals the external target and still reaps the owned adapter", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-dap-external-"));
    const log = join(root, "requests.log");
    let pid: number | undefined;
    try {
      const resolved: ResolvedAdapter = {
        id: "python",
        command: [process.execPath, fake, "--mode=stubborn"],
        source: "config",
      };
      const connection = await establishConnection(resolved, { cwd: root, env: { PI_FAKE_REQUEST_LOG: log } });
      if (!connection.ok) throw new Error(connection.message);
      pid = connection.connection.process?.pid;
      expect(pid).toBeDefined();
      const session = new DebugSession({
        identity: { owner: "external", id: "external", generation: 1, root },
        adapter: resolved,
        descriptor: adapterFor("python"),
        client: connection.connection.client,
        ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
        startupTimeoutMs: 10_000,
        externalTarget: true,
      });
      try {
        const attached = await session.startAttach({ cwd: root, breakpoints: {} }, { request: "attach" });
        expect(attached.status, JSON.stringify(attached)).toBe("ok");
        const cleanup = await session.requestCleanup("test");
        expect(cleanup).toEqual({ session: "released", adapter: "released", target: "detached", residual: [] });
        expect(isAlive(pid!), `adapter pid ${pid} still alive`).toBe(false);
        assertExternalShutdown(await readLog(log));
      } finally {
        session.dispose();
      }
    } finally {
      await killGroup(pid);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("uses terminateDebuggee false for all child and root disconnect paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-dap-external-"));
    const log = join(root, "requests.log");
    let pid: number | undefined;
    try {
      const resolved: ResolvedAdapter = {
        id: "node",
        command: [process.execPath, multi],
        source: "config",
      };
      const connection = await establishConnection(resolved, { cwd: root, env: { PI_FAKE_REQUEST_LOG: log } });
      if (!connection.ok) throw new Error(connection.message);
      pid = connection.connection.process?.pid;
      expect(pid).toBeDefined();
      const session = new DebugSession({
        identity: { owner: "external", id: "external-multi", generation: 1, root },
        adapter: resolved,
        descriptor: adapterFor("node"),
        client: connection.connection.client,
        ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
        ...(connection.connection.endpoint === undefined ? {} : { endpoint: connection.connection.endpoint }),
        startupTimeoutMs: 10_000,
        externalTarget: true,
      });
      try {
        const attached = await session.startAttach({ cwd: root, breakpoints: {} }, { request: "attach" });
        expect(attached.status, JSON.stringify(attached)).toBe("ok");
        await waitUntil(async () => ((await session.getThreads()).data?.length ?? 0) >= 2, 5_000);
        const cleanup = await session.requestCleanup("test");
        expect(cleanup.adapter).toBe("released");
        expect(cleanup.target).toBe("detached");
        expect(cleanup.residual).toEqual([]);
        expect(isAlive(pid!), `adapter pid ${pid} still alive`).toBe(false);
        assertExternalShutdown(await readLog(log));
      } finally {
        session.dispose();
      }
    } finally {
      await killGroup(pid);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("reports unknown detach when external disconnect is rejected", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-dap-external-"));
    let pid: number | undefined;
    try {
      const resolved: ResolvedAdapter = {
        id: "python",
        command: [process.execPath, fake, "--mode=disconnect-fail"],
        source: "config",
      };
      const connection = await establishConnection(resolved, { cwd: root });
      if (!connection.ok) throw new Error(connection.message);
      pid = connection.connection.process?.pid;
      expect(pid).toBeDefined();
      const session = new DebugSession({
        identity: { owner: "external", id: "external-disconnect-fail", generation: 1, root },
        adapter: resolved,
        descriptor: adapterFor("python"),
        client: connection.connection.client,
        ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
        startupTimeoutMs: 10_000,
        externalTarget: true,
      });
      try {
        const attached = await session.startAttach({ cwd: root, breakpoints: {} }, { request: "attach" });
        expect(attached.status, JSON.stringify(attached)).toBe("ok");
        const cleanup = await session.requestCleanup("test");
        expect(cleanup.adapter).toBe("released");
        expect(cleanup.target).toBe("unknown");
        expect(cleanup.residual.join(" ")).toContain("disconnect failed");
        expect(session.state).toBe("cleanup_failed");
        expect(isAlive(pid!), `adapter pid ${pid} still alive`).toBe(false);
        const retry = await session.retryCleanup("retry");
        expect(retry.adapter).toBe("released");
        expect(retry.target).toBe("unknown");
        expect(retry.residual.join(" ")).toContain("disconnect failed");
        expect(retry.residual.join(" ")).not.toContain("client disposed");
        expect(session.state).toBe("cleanup_failed");
      } finally {
        session.dispose();
      }
    } finally {
      await killGroup(pid);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

async function killGroup(pid: number | undefined): Promise<void> {
  if (pid === undefined || !isAlive(pid)) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // 进程组可能已经退出。
  }
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
