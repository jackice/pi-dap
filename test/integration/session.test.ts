import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const fixturePath = fileURLToPath(new URL("../fixtures/fake-dap-adapter.mjs", import.meta.url));
const roots: string[] = [];

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pi-dap-test-"));
  roots.push(root);
  await writeFile(join(root, "main.py"), "print('hello')\n", "utf8");
  return root;
}

async function createSession(
  mode = "normal",
  requestTimeoutMs?: number,
  controlStopTimeoutMs?: number,
): Promise<{ session: DebugSession; root: string }> {
  const root = await workspace();
  const resolved: ResolvedAdapter = {
    id: "python",
    command: [process.execPath, fixturePath, `--mode=${mode}`],
    source: "config",
  };
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  const session = new DebugSession({
    identity: { owner: "owner", id: `session-${mode}`, generation: 1, root },
    adapter: resolved,
    descriptor: adapterFor("python"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    startupTimeoutMs: 10_000,
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
    ...(controlStopTimeoutMs === undefined ? {} : { controlStopTimeoutMs }),
  });
  return { session, root };
}

async function launch(session: DebugSession, root: string) {
  const result = await session.startLaunch({
    program: join(root, "main.py"),
    args: [],
    cwd: root,
    stopOnEntry: true,
    breakpoints: { [join(root, "main.py")]: [3, 7] },
  });
  return result;
}

async function cleanup(session: DebugSession): Promise<void> {
  await session.requestCleanup("test");
  session.dispose();
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("DebugSession handshake", () => {
  it("launches, configures breakpoints and stops on entry", async () => {
    const { session, root } = await createSession();
    try {
      const result = await launch(session, root);
      expect(result.status).toBe("ok");
      expect(["running", "stopped"]).toContain(result.state);
      await waitUntil(() => session.state === "stopped", 2_000);
      const snapshot = session.snapshot();
      expect(snapshot.state).toBe("stopped");
      expect(snapshot.capabilities).toContain("supportsConfigurationDoneRequest");
      expect(snapshot.threads[0]).toMatchObject({ id: 1, stopped: "stopped" });
      expect(session.breakpoints.confirmedFor(join(root, "main.py"))?.breakpoints.map((entry) => entry.verified)).toEqual([
        true,
        true,
      ]);
      const output = session.output.read(0, 1024);
      expect(output.totalBytes).toBeGreaterThan(0);
    } finally {
      await cleanup(session);
    }
  });

  it("succeeds when launch response waits for configurationDone", async () => {
    const { session, root } = await createSession("slow-launch");
    try {
      const result = await launch(session, root);
      expect(result.status).toBe("ok");
    } finally {
      await cleanup(session);
    }
  });

  it("reports failure and cleans up when the adapter exits during handshake", async () => {
    const { session, root } = await createSession("exit-on-config");
    try {
      const result = await launch(session, root);
      expect(result.status).toBe("ok");
      await waitUntil(() => session.state === "terminated" || session.state === "failed", 3_000);
    } finally {
      await cleanup(session);
    }
  });
});

describe("DebugSession control and queries", () => {
  it("replaces the complete breakpoint set, including the empty set", async () => {
    const { session, root } = await createSession("output");
    try {
      await launch(session, root);
      const file = join(root, "main.py");
      const added = await session.setBreakpoint(file, 12);
      expect(added.status).toBe("ok");
      const removed = await session.removeBreakpoint(file, 3);
      expect(removed.status).toBe("ok");
      const cleared = await session.removeBreakpoint(file, 7);
      expect(cleared.status).toBe("ok");
      const emptied = await session.removeBreakpoint(file, 12);
      expect(emptied.status).toBe("ok");
      expect(session.breakpoints.lines(file)).toEqual([]);
      const wire = session.output.read(0, 64 * 1024).chunks.map((chunk) => chunk.text).join("");
      expect(wire).toContain("setBreakpoints:[3,7]");
      expect(wire).toContain("setBreakpoints:[7,12]");
      expect(wire).toContain("setBreakpoints:[]");
    } finally {
      await cleanup(session);
    }
  });

  it("pages stack frames and rejects stale handles after continue", async () => {
    const { session, root } = await createSession();
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const first = await session.stackTrace(1, 10);
      expect(first.data).toHaveLength(10);
      const cursorWarning = (first.warnings ?? []).find((warning) => warning.includes("cursor:"));
      expect(cursorWarning).toBeDefined();
      const cursor = cursorWarning!.split("cursor: ")[1]!;
      const second = await session.stackTrace(1, 10, cursor);
      expect(second.data?.[0]?.location?.line).toBe(20);
      const frameHandle = first.data![0]!.handle;
      const scopes = await session.scopes(frameHandle);
      expect(scopes.data?.find((scope) => scope.name === "Globals")?.expensive).toBe(true);

      const resumed = await session.resume("continue", 1);
      expect(resumed.status).toBe("ok");
      await waitUntil(() => session.state === "running", 2_000);
      const stale = await session.scopes(frameHandle);
      expect(stale.status).toBe("stale");
      expect(stale.code).toBe("E_STALE_HANDLE");
      const staleStack = await session.stackTrace(1, 10, cursor);
      expect(staleStack.status).toBe("stale");
    } finally {
      await cleanup(session);
    }
  });

  it("pages variables and respects handle typing", async () => {
    const { session, root } = await createSession();
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const frames = await session.stackTrace(1, 1);
      const scopes = await session.scopes(frames.data![0]!.handle);
      const locals = scopes.data!.find((scope) => scope.name === "Locals")!;
      const first = await session.variables(locals.handle, 10);
      expect(first.data).toHaveLength(10);
      expect(first.data?.[5]).toMatchObject({ name: "var5", hasChildren: true });
      const cursor = (first.warnings ?? []).find((warning) => warning.includes("cursor:"))!.split("cursor: ")[1]!;
      const second = await session.variables(locals.handle, 10, cursor);
      expect(second.data?.[0]?.name).toBe("var10");

      const wrongType = await session.variables(frames.data![0]!.handle, 10);
      expect(wrongType.status).toBe("stale");
    } finally {
      await cleanup(session);
    }
  });

  it("evaluates expressions and reports output streams", async () => {
    const { session, root } = await createSession("output");
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const frames = await session.stackTrace(1, 1);
      const evaluated = await session.evaluate(frames.data![0]!.handle, "x + 1");
      expect(evaluated.data?.expressionResult).toBe("42");
      const output = session.readOutput(undefined, 4096);
      expect(output.data?.text).toContain("hello 世界");
      const text = session.readOutput(undefined, 4096).data?.text ?? "";
      expect(text).toContain("[stdout] hello 世界");
      expect(text).toContain("[stderr] warn red");
      expect(text).not.toContain("\u001b");
      expect(text).not.toContain("telemetry-secret");
    } finally {
      await cleanup(session);
    }
  });

  it("answers unsupported reverse requests without hanging", async () => {
    const { session, root } = await createSession("reverse");
    try {
      await launch(session, root);
      await waitUntil(
        () => session.output.read(0, 4096).chunks.some((chunk) => chunk.text.includes("reverse-response:false")),
        2_000,
      );
      const text = session.output.read(0, 4096).chunks.map((chunk) => chunk.text).join("");
      expect(text).toContain("reverse-response:false");
    } finally {
      await cleanup(session);
    }
  });

  it("rejects unsupported startDebugging and stays single-root", async () => {
    const { session, root } = await createSession("start-debugging");
    try {
      await launch(session, root);
      await waitUntil(
        () => session.output.read(0, 4096).chunks.some((chunk) => chunk.text.includes("reverse-response:false")),
        2_000,
      );
      const text = session.output.read(0, 4096).chunks.map((chunk) => chunk.text).join("");
      expect(text).toContain("reverse-response:false");
    } finally {
      await cleanup(session);
    }
  });

  it("bounds output flood and reports drops", async () => {
    const { session, root } = await createSession("flood");
    try {
      await launch(session, root);
      await waitUntil(() => session.output.totalBytes > 128 * 1024, 5_000);
      const slice = session.readOutput("0", 4096);
      expect(slice.data?.lost).toBe(true);
      expect(slice.data?.truncated).toBe(true);
      expect(slice.warnings?.[0]).toContain("dropped");
    } finally {
      await cleanup(session);
    }
  });

  it("advances to running on a successful continue without a continued event", async () => {
    const { session, root } = await createSession("no-continued");
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const resumed = await session.resume("continue", 1);
      expect(resumed.status).toBe("ok");
      expect(resumed.state).toBe("running");
      expect(session.state).toBe("running");
      const threads = await session.getThreads();
      expect(threads.data?.[0]?.stopped).toBe("running");
    } finally {
      await cleanup(session);
    }
  });

  it("maps all step actions to valid DAP commands", async () => {
    const { session, root } = await createSession();
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      for (const action of ["step_in", "step_over", "step_out"] as const) {
        const result = await session.resume(action, 1);
        expect(result.status, `${action}: ${JSON.stringify(result)}`).toBe("ok");
        expect(session.state).toBe("stopped");
      }
    } finally {
      await cleanup(session);
    }
  });

  it("ignores output events while waiting for a step to stop", async () => {
    const { session, root } = await createSession("slow-step");
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const startedAt = Date.now();
      const resumed = await session.resume("step_over", 1);
      const elapsed = Date.now() - startedAt;
      expect(resumed.status).toBe("ok");
      expect(elapsed).toBeGreaterThanOrEqual(100);
      expect(session.state).toBe("stopped");
    } finally {
      await cleanup(session);
    }
  });

  it("waits through continued events for the target stop", async () => {
    const { session, root } = await createSession("continued-then-stopped");
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const startedAt = Date.now();
      const result = await session.resume("step_over", 1);
      expect(result.status, JSON.stringify(result)).toBe("ok");
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(150);
      expect(result.state).toBe("stopped");
      expect(session.state).toBe("stopped");
    } finally {
      await cleanup(session);
    }
  });

  it("keeps result, session and thread state consistent when a step stop times out", async () => {
    const { session, root } = await createSession("step-no-stop", undefined, 1_000);
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const result = await session.resume("step_over", 1);
      expect(result.status).toBe("ok");
      expect(result.state).toBe("running");
      expect(session.state).toBe("running");
      const threads = await session.getThreads();
      expect(threads.data?.[0]?.stopped).toBe("running");
    } finally {
      await cleanup(session);
    }
  });

  it("removes an exited thread from caches and routing", async () => {
    const { session, root } = await createSession("thread-exit");
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const threads = await session.getThreads();
      expect(threads.data?.map((thread) => thread.id)).toEqual([1, 2]);
      await waitUntil(() => session.snapshot().threads.length === 1, 2_000);
      expect(session.snapshot().threads.map((thread) => thread.id)).toEqual([1]);
      const stack = await session.stackTrace(2);
      expect(stack.status).toBe("error");
      expect(stack.code).toBe("E_THREAD");
    } finally {
      await cleanup(session);
    }
  });

  it("warns that a locally cancelled evaluate may still run remotely", async () => {
    const { session, root } = await createSession("slow-eval");
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const controller = new AbortController();
      const pending = session.evaluate(undefined, "x + 1", controller.signal);
      setTimeout(() => controller.abort(), 20);
      const result = await pending;
      expect(result.status).toBe("cancelled");
      expect(result.warnings?.join(" ")).toContain("target may still execute");
    } finally {
      await cleanup(session);
    }
  });

  it("cancels waiting for a step stop without terminating the session", async () => {
    const { session, root } = await createSession("slow-step");
    try {
      await launch(session, root);
      await waitUntil(() => session.state === "stopped", 2_000);
      const controller = new AbortController();
      const pending = session.resume("step_over", 1, controller.signal);
      setTimeout(() => controller.abort(), 20);
      const result = await pending;
      expect(result.status).toBe("cancelled");
      expect(result.code).toBe("E_CANCELLED");
      const threads = await session.getThreads();
      expect(threads.status).toBe("ok");
    } finally {
      await cleanup(session);
    }
  });

  it("marks timed-out breakpoint calls unknown and resends the full set on sync", async () => {
    const { session, root } = await createSession("breakpoint-timeout", 200);
    try {
      const launched = await session.startLaunch({
        program: join(root, "main.py"),
        args: [],
        cwd: root,
        stopOnEntry: true,
        breakpoints: {},
      });
      expect(launched.status).toBe("ok");
      const file = join(root, "main.py");
      const timedOut = await session.setBreakpoint(file, 11);
      expect(timedOut.code).toBe("E_BREAKPOINT");
      expect(session.breakpoints.confirmedFor(file)?.state).toBe("unknown");
      const synced = await session.syncBreakpoints(file);
      expect(synced.status).toBe("ok");
      expect(session.breakpoints.confirmedFor(file)?.state).toBe("confirmed");
      const cleared = await session.removeBreakpoint(file, 11);
      expect(cleared.status).toBe("ok");
      const wire = session.output.read(0, 64 * 1024).chunks.map((chunk) => chunk.text).join("");
      expect(wire).toContain("setBreakpoints:[11]");
      expect(wire).toContain("setBreakpoints:[]");
    } finally {
      await cleanup(session);
    }
  });

  it("shares one cleanup between concurrent terminate requests", async () => {
    const { session, root } = await createSession();
    await launch(session, root);
    const first = session.requestCleanup("first");
    const second = session.requestCleanup("second");
    expect(first).toBe(second);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toBe(b);
    expect(a.residual).toEqual([]);
    expect(session.state).toBe("terminated");
    session.dispose();
  });

  it("leaves unverified breakpoints unmarked", async () => {
    const { session, root } = await createSession("unverified");
    try {
      const result = await launch(session, root);
      expect(result.status).toBe("ok");
      const confirmed = session.breakpoints.confirmedFor(join(root, "main.py"));
      expect(confirmed?.breakpoints.every((entry) => entry.verified === false)).toBe(true);
    } finally {
      await cleanup(session);
    }
  });
});

describe("DebugSession cleanup", () => {
  it("terminates owned processes and reports released resources", async () => {
    const { session, root } = await createSession();
    await launch(session, root);
    const cleanupResult = await session.requestCleanup("test");
    expect(cleanupResult.adapter).toBe("released");
    expect(cleanupResult.target).toBe("exited");
    expect(cleanupResult.residual).toEqual([]);
    expect(session.state).toBe("terminated");
    session.dispose();
  });
});

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("DebugSession cleanup retry", () => {
  it("can complete a bounded retry after cleanup_failed", async () => {
    const { session, root } = await createSession();
    await launch(session, root);
    const real = (session as unknown as { processHandle?: { pid: number } }).processHandle;
    let alive = true;
    let failSignals = true;
    const stub = {
      pid: real?.pid ?? 999_999,
      hasExited: false,
      stderrTail: "",
      isGroupAlive: () => alive,
      signalGroup: () => {
        if (failSignals) return false;
        alive = false;
        return true;
      },
      waitExit: async () => undefined,
      child: { stdin: null, stdout: null, stderr: null },
    };
    (session as unknown as { processHandle: typeof stub }).processHandle = stub;
    const first = await session.requestCleanup("first attempt");
    expect(first.residual.length).toBeGreaterThan(0);
    expect(session.state).toBe("cleanup_failed");
    failSignals = false;
    const retry = await session.retryCleanup("retry");
    expect(retry.residual).toEqual([]);
    expect(session.state).toBe("terminated");
    if (real !== undefined) {
      try {
        process.kill(-real.pid, "SIGKILL");
      } catch {
        // 真实进程可能已由 adapter 自行退出。
      }
    }
    session.dispose();
  });
});

describe("DebugSession cleanup failure", () => {
  it("reports cleanup_failed when an owned process cannot be confirmed reaped", async () => {
    const { session, root } = await createSession();
    await launch(session, root);
    const real = (session as unknown as { processHandle?: { pid: number; signalGroup(signal: string): boolean } }).processHandle;
    const stub = {
      pid: real?.pid ?? 999_999,
      hasExited: false,
      stderrTail: "",
      isGroupAlive: () => true,
      signalGroup: () => false,
      waitExit: async () => undefined,
      child: { stdin: null, stdout: null, stderr: null },
    };
    (session as unknown as { processHandle: typeof stub }).processHandle = stub;
    const cleanupResult = await session.requestCleanup("test");
    expect(cleanupResult.adapter).toBe("failed");
    expect(cleanupResult.residual.length).toBeGreaterThan(0);
    expect(session.state).toBe("cleanup_failed");
    if (real !== undefined) {
      try {
        process.kill(-real.pid, "SIGKILL");
      } catch {
        // 真实进程可能已由 adapter 自行退出。
      }
    }
    session.dispose();
  });
});
