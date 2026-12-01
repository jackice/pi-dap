import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = fileURLToPath(new URL("../../fixtures/node", import.meta.url));
const program = join(root, "worker_parent_auto.cjs");
const source = join(root, "worker.js");
const server = process.env.PI_DAP_JS_DEBUG_SERVER ?? fileURLToPath(new URL("../../.tools/vscode-js-debug/dist/src/dapDebugServer.js", import.meta.url));

async function session(): Promise<DebugSession> {
  const resolved: ResolvedAdapter = { id: "node", command: [process.execPath, server], source: "config" };
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  return new DebugSession({
    identity: { owner: "multi", id: "multi", generation: 1, root },
    adapter: resolved,
    descriptor: adapterFor("node"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    ...(connection.connection.endpoint === undefined ? {} : { endpoint: connection.connection.endpoint }),
    startupTimeoutMs: 60_000,
  });
}

describe.runIf(existsSync(server))("P1 Node real autoAttach multi-target", () => {
  it("auto-attaches a forked worker and routes stack/variables to it", async () => {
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
      await waitUntil(() => debug.state === "stopped", 15_000);
      const rootThreads = await debug.getThreads();
      const rootThread = rootThreads.data?.[0];
      expect(rootThread).toBeDefined();
      await debug.resume("continue", rootThread!.id);
      let worker;
      await waitUntil(async () => {
        const threads = await debug.getThreads();
        worker = threads.data?.find((thread) => thread.name.includes("worker.js") && thread.stopped === "stopped");
        return worker !== undefined;
      }, 20_000);
      expect(worker).toBeDefined();
      const stack = await debug.stackTrace(worker!.id, 5);
      const top = stack.data?.find((frame) => frame.location !== undefined) ?? stack.data?.[0];
      expect(top?.location?.path).toBe(source);
      expect(top?.location?.line).toBe(2);
      const scopes = await debug.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      expect(locals).toBeDefined();
      const variables = await debug.variables(locals!.handle, 10);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");
      const cleanup = await debug.requestCleanup("e2e");
      expect(cleanup.residual).toEqual([]);
      debug.dispose();
    } catch (error) {
      await debug.requestCleanup("e2e");
      debug.dispose();
      throw error;
    }
  }, 120_000);
});

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
