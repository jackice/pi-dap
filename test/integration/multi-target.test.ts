import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const fixture = fileURLToPath(new URL("../fixtures/fake-multi-adapter.mjs", import.meta.url));
const source = "/tmp/child.js";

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
