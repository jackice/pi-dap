import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-multi-adapter.mjs", import.meta.url));
const source = "/tmp/child.js";

interface SessionInternals {
  children: Map<string, unknown>;
  pendingChildren: Map<string, unknown>;
  rootPromoted: boolean;
}

function childState(session: DebugSession): SessionInternals {
  // 集成测试需要核对在途与已登记子会话表，避免仅凭最终线程数误判竞态。
  return session as unknown as SessionInternals;
}

async function createModeSession(mode: string): Promise<DebugSession> {
  const resolved: ResolvedAdapter = {
    id: "node",
    command: [process.execPath, fixture, `--mode=${mode}`],
    source: "config",
  };
  const connection = await establishConnection(resolved, { cwd: "/tmp" });
  if (!connection.ok) throw new Error(connection.message);
  process.env.PI_FAKE_SOURCE = source;
  return new DebugSession({
    identity: { owner: `multi-${mode}`, id: `multi-${mode}`, generation: 1, root: "/tmp" },
    adapter: resolved,
    descriptor: adapterFor("node"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    ...(connection.connection.endpoint === undefined ? {} : { endpoint: connection.connection.endpoint }),
    startupTimeoutMs: 10_000,
  });
}

function outputText(session: DebugSession): string {
  return session.output.read(0, 64 * 1024).chunks.map((chunk) => chunk.text).join("");
}

async function launchRoot(session: DebugSession): Promise<void> {
  const launched = await session.startLaunch({
    program: "/tmp/app.js",
    args: [],
    cwd: "/tmp",
    stopOnEntry: true,
    breakpoints: {},
  });
  expect(launched.status, JSON.stringify(launched)).toBe("ok");
}

async function settleCleaned(session: DebugSession): Promise<void> {
  await session.requestCleanup("test");
  session.dispose();
}

describe("multi-target child registry", () => {
  it("tracks a secondary child target and routes stack/variables to it", async () => {
    const resolved: ResolvedAdapter = { id: "node", command: [process.execPath, fixture], source: "config" };
    const connection = await establishConnection(resolved, { cwd: "/tmp" });
    if (!connection.ok) throw new Error(connection.message);
    const session = new DebugSession({
      identity: { owner: "multi", id: "multi", generation: 1, root: "/tmp" },
      adapter: resolved,
      descriptor: adapterFor("node"),
      client: connection.connection.client,
      ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
      ...(connection.connection.endpoint === undefined ? {} : { endpoint: connection.connection.endpoint }),
      startupTimeoutMs: 10_000,
    });
    process.env.PI_FAKE_SOURCE = source;
    try {
      const launched = await session.startLaunch({ program: "/tmp/app.js", args: [], cwd: "/tmp", stopOnEntry: true, breakpoints: { [source]: [2] } });
      expect(launched.status, JSON.stringify(launched)).toBe("ok");
      let worker;
      await waitUntil(async () => {
        const threads = await session.getThreads();
        worker = threads.data?.find((thread) => thread.name.includes("worker") && thread.stopped === "stopped");
        return worker !== undefined;
      }, 10_000);
      expect(worker).toBeDefined();
      const stack = await session.stackTrace(worker!.id, 5);
      const top = stack.data?.find((frame) => frame.location !== undefined) ?? stack.data?.[0];
      expect(top?.location?.path).toBe(source);
      expect(top?.location?.line).toBe(2);
      const scopes = await session.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      expect(locals).toBeDefined();
      const variables = await session.variables(locals!.handle, 10);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
      session.dispose();
    } finally {
      await session.requestCleanup("test");
      session.dispose();
    }
  }, 30_000);
});

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitForStoppedTargets(session: DebugSession): Promise<{ rootId: number; childId: number }> {
  let ids: { rootId: number; childId: number } | undefined;
  await waitUntil(async () => {
    const threads = await session.getThreads();
    const root = threads.data?.find((thread) => thread.name === "parent");
    const child = threads.data?.find((thread) => thread.name.includes("worker"));
    if (root?.stopped === "stopped" && child?.stopped === "stopped" && childState(session).children.size === 1) {
      ids = { rootId: root.id, childId: child.id };
      return true;
    }
    return false;
  }, 5_000);
  if (ids === undefined) throw new Error("stopped targets were not observed");
  return ids;
}

describe("child target lifecycle", () => {
  it("caps concurrent startDebugging requests including pending children", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const session = await createModeSession("many-children");
    try {
      await launchRoot(session);
      await waitUntil(() => outputText(session).includes("marker:many-children-settled"), 10_000);
      const threads = await session.getThreads();
      expect(threads.data?.length).toBe(4);
      expect(childState(session).children.size).toBe(3);
      expect(childState(session).pendingChildren.size).toBe(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await settleCleaned(session);
    }
  }, 30_000);

  it("drains a pending child initialize during cleanup without late registration", async () => {
    const session = await createModeSession("slow-child-init");
    try {
      await launchRoot(session);
      await waitUntil(() => outputText(session).includes("marker:child-init:"), 5_000);
      expect(childState(session).pendingChildren.size).toBe(1);
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
      // 等待 fixture 中 300ms 迟到的 initialize 响应窗口，确认没有清理后登记。
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(childState(session).children.size).toBe(0);
      expect(childState(session).pendingChildren.size).toBe(0);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("drains a child in launch stage during cleanup without late registration", async () => {
    const session = await createModeSession("slow-child-launch");
    try {
      await launchRoot(session);
      await waitUntil(() => outputText(session).includes("marker:child-launch:"), 5_000);
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
      // 等待 fixture 中 300ms 迟到的 initialized 事件窗口，确认没有清理后登记。
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(childState(session).children.size).toBe(0);
      expect(childState(session).pendingChildren.size).toBe(0);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("reports child initialize failure without an unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const session = await createModeSession("child-init-fail");
    try {
      await launchRoot(session);
      await waitUntil(() => outputText(session).includes("marker:child-init-fail:"), 5_000);
      await waitUntil(() => childState(session).pendingChildren.size === 0, 2_000);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(unhandled).toEqual([]);
      expect(childState(session).children.size).toBe(0);
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await settleCleaned(session);
    }
  }, 30_000);

  it("rolls back a child launch failure without keeping a promoted target", async () => {
    const session = await createModeSession("child-launch-fail");
    try {
      await launchRoot(session);
      await waitUntil(() => outputText(session).includes("marker:child-launch-fail:parent"), 5_000);
      await waitUntil(() => childState(session).pendingChildren.size === 0, 3_000);
      expect(childState(session).rootPromoted).toBe(false);
      expect(childState(session).children.size).toBe(0);
      const threads = await session.getThreads();
      expect(threads.status).toBe("ok");
      expect(threads.data?.length).toBe(1);
      expect(threads.data?.[0]?.name).toBe("root");
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("rolls back a child when configurationDone fails", async () => {
    const session = await createModeSession("child-config-fail");
    try {
      await launchRoot(session);
      await waitUntil(() => outputText(session).includes("marker:child-config-fail:parent"), 5_000);
      await waitUntil(() => childState(session).pendingChildren.size === 0, 3_000);
      expect(childState(session).rootPromoted).toBe(false);
      expect(childState(session).children.size).toBe(0);
      const threads = await session.getThreads();
      expect(threads.status).toBe("ok");
      expect(threads.data?.length).toBe(1);
      expect(threads.data?.[0]?.name).toBe("root");
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("does not let a child stop end the root step wait early", async () => {
    const session = await createModeSession("step-isolation");
    try {
      await launchRoot(session);
      await waitUntil(
        () => session.state === "stopped" && childState(session).children.size === 1,
        5_000,
      );
      const startedAt = Date.now();
      const result = await session.resume("step_over", 1);
      expect(result.status, JSON.stringify(result)).toBe("ok");
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(150);
      expect(result.state).toBe("stopped");
      expect(session.state).toBe("stopped");
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("keeps the session stopped when only the child continues", async () => {
    const session = await createModeSession("aggregation");
    try {
      await launchRoot(session);
      const { rootId, childId } = await waitForStoppedTargets(session);
      const childResult = await session.resume("continue", childId);
      expect(childResult.status, JSON.stringify(childResult)).toBe("ok");
      expect(childResult.state).toBe("stopped");
      expect(session.state).toBe("stopped");
      const afterChild = await session.getThreads();
      expect(afterChild.data?.find((thread) => thread.id === rootId)?.stopped).toBe("stopped");
      expect(afterChild.data?.find((thread) => thread.id === childId)?.stopped).toBe("running");
      const rootResult = await session.resume("continue", rootId);
      expect(rootResult.status, JSON.stringify(rootResult)).toBe("ok");
      expect(rootResult.state).toBe("running");
      expect(session.state).toBe("running");
      const afterRoot = await session.getThreads();
      expect(afterRoot.data?.find((thread) => thread.id === rootId)?.stopped).toBe("running");
      expect(afterRoot.data?.find((thread) => thread.id === childId)?.stopped).toBe("running");
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("keeps the session stopped when only the root continues", async () => {
    const session = await createModeSession("aggregation-root-first");
    try {
      await launchRoot(session);
      const { rootId, childId } = await waitForStoppedTargets(session);
      const rootResult = await session.resume("continue", rootId);
      expect(rootResult.status, JSON.stringify(rootResult)).toBe("ok");
      expect(rootResult.state).toBe("stopped");
      expect(session.state).toBe("stopped");
      const afterRoot = await session.getThreads();
      expect(afterRoot.data?.find((thread) => thread.id === rootId)?.stopped).toBe("running");
      expect(afterRoot.data?.find((thread) => thread.id === childId)?.stopped).toBe("stopped");
      const childResult = await session.resume("continue", childId);
      expect(childResult.status, JSON.stringify(childResult)).toBe("ok");
      expect(childResult.state).toBe("running");
      expect(session.state).toBe("running");
      const afterChild = await session.getThreads();
      expect(afterChild.data?.find((thread) => thread.id === rootId)?.stopped).toBe("running");
      expect(afterChild.data?.find((thread) => thread.id === childId)?.stopped).toBe("running");
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("recomputes session state when a stopped child exits", async () => {
    const session = await createModeSession("aggregation-child-exit");
    try {
      await launchRoot(session);
      const { rootId } = await waitForStoppedTargets(session);
      const rootResult = await session.resume("continue", rootId);
      expect(rootResult.state, JSON.stringify(rootResult)).toBe("stopped");
      await waitUntil(() => childState(session).children.size === 0, 3_000);
      expect(session.state).toBe("running");
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);

  it("does not let one child initialized event wake another child", async () => {
    const session = await createModeSession("child-init-isolation");
    try {
      await launchRoot(session);
      await waitUntil(
        () => !childState(session).pendingChildren.has("worker-1") && childState(session).pendingChildren.has("parent-1"),
        800,
      );
      expect(childState(session).children.has("worker-1")).toBe(true);
      expect(childState(session).pendingChildren.has("parent-1")).toBe(true);
      const cleanup = await session.requestCleanup("test");
      expect(cleanup.residual).toEqual([]);
    } finally {
      await settleCleaned(session);
    }
  }, 30_000);
});
