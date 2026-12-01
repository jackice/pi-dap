import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = fileURLToPath(new URL("../../fixtures/go", import.meta.url));
const dlv = process.env.PI_DAP_DLV ?? fileURLToPath(new URL("../../.tools/bin/dlv", import.meta.url));
const source = join(root, "main.go");

async function session(): Promise<DebugSession> {
  const resolved: ResolvedAdapter = { id: "go", command: [dlv, "dap"], source: "config" };
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  return new DebugSession({
    identity: { owner: "e2e", id: "go", generation: 1, root },
    adapter: resolved,
    descriptor: adapterFor("go"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    ...(connection.connection.endpoint === undefined ? {} : { endpoint: connection.connection.endpoint }),
    startupTimeoutMs: 60_000,
  });
}

describe("go/delve fixture", () => {
  it("launches the package directory and exposes goroutine locals", async () => {
    const debug = await session();
    try {
      const launched = await debug.startLaunch({
        program: root,
        args: [],
        cwd: root,
        stopOnEntry: true,
        breakpoints: { [source]: [6] },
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
      expect(top?.location?.path).toBe(source);
      expect(top?.location?.line).toBe(6);
      const scopes = await debug.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      expect(locals).toBeDefined();
      const variables = await debug.variables(locals!.handle, 20);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");
      const evaluated = await debug.evaluate(top!.handle, "a + b");
      expect(evaluated.data?.expressionResult).toBe("5");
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
