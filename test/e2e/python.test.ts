import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = fileURLToPath(new URL("../../fixtures/python", import.meta.url));
const python = join(root, ".venv", "bin", "python");
const program = join(root, "main.py");

async function session(): Promise<DebugSession> {
  const resolved: ResolvedAdapter = { id: "python", command: [python, "-m", "debugpy.adapter"], source: "config" };
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  return new DebugSession({
    identity: { owner: "e2e", id: "python", generation: 1, root },
    adapter: resolved,
    descriptor: adapterFor("python"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    startupTimeoutMs: 30_000,
  });
}

describe("python/debugpy fixture", () => {
  it("stops on entry, hits a breakpoint, exposes locals and evaluates", async () => {
    const debug = await session();
    try {
      const launched = await debug.startLaunch({
        program,
        args: [],
        cwd: root,
        stopOnEntry: true,
        breakpoints: { [program]: [3] },
      });
      expect(launched.status, JSON.stringify(launched.warnings)).toBe("ok");
      expect(launched.state).toBe("stopped");
      await waitUntil(() => debug.state === "stopped", 15_000);
      const threads = await debug.getThreads();
      expect(threads.status).toBe("ok");
      const thread = threads.data?.[0];
      expect(thread).toBeDefined();

      const resumed = await debug.resume("continue", thread!.id);
      expect(resumed.status, JSON.stringify(resumed)).toBe("ok");
      await waitUntil(() => debug.state === "stopped" && (debug.snapshot().stopReason ?? "").includes("breakpoint"), 15_000);
      const stack = await debug.stackTrace(thread!.id, 5);
      expect(stack.status, JSON.stringify(stack.warnings)).toBe("ok");
      const top = stack.data?.[0];
      expect(top?.location?.path).toBe(program);
      expect(top?.location?.line).toBe(3);
      const scopes = await debug.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      expect(locals).toBeDefined();
      const variables = await debug.variables(locals!.handle, 20);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");
      expect(values["total"]).toBe("5");
      const evaluated = await debug.evaluate(top!.handle, "a * b");
      expect(evaluated.data?.expressionResult).toBe("6");
      await debug.resume("continue", thread!.id);
      await waitUntil(() => debug.state === "terminated" || debug.state === "failed", 15_000);
      const output = debug.readOutput(undefined, 4096);
      expect(output.data?.text ?? "").toContain("result=5");
    } finally {
      const cleanup = await debug.requestCleanup("e2e");
      expect(cleanup.residual).toEqual([]);
      debug.dispose();
    }
  }, 60_000);
});

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
