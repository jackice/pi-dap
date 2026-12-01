import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = fileURLToPath(new URL("../../fixtures/node-ts", import.meta.url));
const server = process.env.PI_DAP_JS_DEBUG_SERVER ?? fileURLToPath(new URL("../../.tools/vscode-js-debug/dist/src/dapDebugServer.js", import.meta.url));
const program = join(root, "build", "main.js");
const source = join(root, "src", "main.ts");

async function session(): Promise<DebugSession> {
  const resolved: ResolvedAdapter = { id: "node", command: [process.execPath, server], source: "config" };
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  return new DebugSession({
    identity: { owner: "e2e", id: "node-ts", generation: 1, root },
    adapter: resolved,
    descriptor: adapterFor("node"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    ...(connection.connection.endpoint === undefined ? {} : { endpoint: connection.connection.endpoint }),
    startupTimeoutMs: 60_000,
  });
}

describe("node source maps", () => {
  it("maps a compiled breakpoint back to the TypeScript source", async () => {
    const debug = await session();
    try {
      const launched = await debug.startLaunch({
        program,
        args: [],
        cwd: root,
        stopOnEntry: true,
        breakpoints: { [source]: [7] },
      });
      expect(launched.status, JSON.stringify(launched)).toBe("ok");
      await waitUntil(() => debug.state === "stopped", 30_000);
      const threads = await debug.getThreads();
      const thread = threads.data?.[0];
      expect(thread).toBeDefined();
      await debug.resume("continue", thread!.id);
      await waitUntil(() => debug.state === "stopped" && (debug.snapshot().stopReason ?? "").includes("breakpoint"), 30_000);
      const stack = await debug.stackTrace(thread!.id, 5);
      const top = stack.data?.[0];
      expect(top?.location?.path).toBe(source);
      expect(top?.location?.line).toBe(7);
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
