import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = fileURLToPath(new URL("../../fixtures/rust", import.meta.url));
const lldbDap = process.env.PI_DAP_LLDB ?? "/Applications/Xcode.app/Contents/Developer/usr/bin/lldb-dap";
const program = join(root, "target", "debug", "pidap-fixture");
const source = join(root, "src", "main.rs");

async function session(): Promise<DebugSession> {
  const resolved: ResolvedAdapter = { id: "rust", command: [lldbDap], source: "config" };
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  return new DebugSession({
    identity: { owner: "e2e", id: "rust", generation: 1, root },
    adapter: resolved,
    descriptor: adapterFor("rust"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    startupTimeoutMs: 60_000,
  });
}

describe("rust/lldb-dap fixture", () => {
  it("launches the debug binary and exposes locals", async () => {
    const debug = await session();
    try {
      const launched = await debug.startLaunch({
        program,
        args: [],
        cwd: root,
        stopOnEntry: true,
        breakpoints: { [source]: [2] },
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
