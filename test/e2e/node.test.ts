import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = fileURLToPath(new URL("../../fixtures/node", import.meta.url));
const server = process.env.PI_DAP_JS_DEBUG_SERVER ?? fileURLToPath(new URL("../../.tools/vscode-js-debug/dist/src/dapDebugServer.js", import.meta.url));
const program = join(root, "main.js");

async function session(): Promise<DebugSession> {
  const resolved: ResolvedAdapter = { id: "node", command: [process.execPath, server], source: "config" };
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  return new DebugSession({
    identity: { owner: "e2e", id: "node", generation: 1, root },
    adapter: resolved,
    descriptor: adapterFor("node"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    ...(connection.connection.endpoint === undefined ? {} : { endpoint: connection.connection.endpoint }),
    startupTimeoutMs: 60_000,
  });
}

describe("node/js-debug fixture", () => {
  it("launches a single Node target and exposes locals", async () => {
    const debug = await session();
    try {
      const launched = await debug.startLaunch({
        program,
        args: [],
        cwd: root,
        stopOnEntry: true,
        breakpoints: { [program]: [2] },
      });
      expect(launched.status, JSON.stringify(launched)).toBe("ok");
      await waitUntil(() => debug.state === "stopped", 30_000);
      const threads = await debug.getThreads();
      const thread = threads.data?.[0];
      expect(thread).toBeDefined();
      await debug.resume("continue", thread!.id);
      await waitUntil(() => debug.state === "stopped" && (debug.snapshot().stopReason ?? "").includes("breakpoint"), 30_000);
      const stack = await debug.stackTrace(thread!.id, 5);
      expect(stack.status, JSON.stringify(stack.warnings)).toBe("ok");
      const top = stack.data?.[0];
      expect(top?.location?.path).toBe(program);
      expect(top?.location?.line).toBe(2);
      const scopes = await debug.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      expect(locals).toBeDefined();
      const variables = await debug.variables(locals!.handle, 20);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");
    } finally {
      const cleanup = await debug.requestCleanup("e2e");
      expect(cleanup.residual).toEqual([]);
      debug.dispose();
    }
  }, 120_000);
});

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
