import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { readLoopbackListeners, readProcessIdentity } from "../../src/platform/process.js";

const root = fileURLToPath(new URL("../../fixtures/node", import.meta.url));
const source = join(root, "attach_target.js");
const server = process.env.PI_DAP_JS_DEBUG_SERVER ?? fileURLToPath(new URL("../../.tools/vscode-js-debug/dist/src/dapDebugServer.js", import.meta.url));

async function freePort(): Promise<number> {
  const srv = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (address === null || typeof address === "string") reject(new Error("no port"));
      else resolve(address.port);
    });
  });
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function startTarget(): Promise<{ child: ChildProcess; pid: number; port: number }> {
  const port = await freePort();
  const child = spawn(process.execPath, ["--inspect=127.0.0.1:" + String(port), source], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("target did not start")), 10_000);
    const onData = (chunk: Buffer): void => {
      const match = /READY (\d+)/.exec(chunk.toString("utf8"));
      if (match !== null) {
        clearTimeout(timer);
        child.stdout?.off("data", onData);
        resolve(Number(match[1]));
      }
    };
    child.stdout?.on("data", onData);
  });
  return { child, pid, port };
}

describe.runIf(["darwin", "linux"].includes(process.platform) && existsSync(server))("P1 Node endpoint attach", () => {
  it("attaches to a Node inspector endpoint and leaves the target alive", async () => {
    const target = await startTarget();
    const identity = await readProcessIdentity(target.pid);
    expect(identity).toBeDefined();
    const listeners = await readLoopbackListeners(target.port);
    expect(listeners.some((entry) => entry.pid === target.pid)).toBe(true);
    const config: DapConfig = {
      adapters: { node: { command: [process.execPath, server] } },
      profiles: {
        inspect: {
          request: "attach",
          adapter: "node",
          host: "127.0.0.1",
          port: target.port,
          targetIdentity: identity!,
          listenerIdentity: identity!,
          connectionRef: "node-attach-fixture",
        },
      },
      preauthorizations: [
        {
          action: "attach",
          workspaceRoot: root,
          profile: "inspect",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          targetIdentity: identity!,
          listenerIdentity: identity!,
          connectionRef: "node-attach-fixture",
        },
      ],
    };
    const service = new DebugService({
      owner: "p1-node",
      root,
      agentDir: root,
      trusted: true,
      config,
      resolver: new AdapterResolver({
        env: process.env,
        pathDirs: [],
        overrides: { node: { command: [process.execPath, server] } },
      }),
      policy: new DebugPolicy(),
    });
    try {
      const attached = await service.attach(
        { action: "attach", profile: "inspect", breakpoints: [{ file: source, line: 2 }] },
        { mode: "preauthorized" },
      );
      expect(attached.status, JSON.stringify(attached)).toBe("ok");
      const session = service.session!;
      await waitUntil(() => session.state === "stopped" && (session.snapshot().stopReason ?? "").includes("breakpoint"), 15_000);
      const threads = await session.getThreads();
      const thread = threads.data?.[0];
      expect(thread).toBeDefined();
      const stack = await session.stackTrace(thread!.id, 5);
      const top = stack.data?.[0];
      expect(top?.location?.path).toBe(source);
      expect(top?.location?.line).toBe(2);
      const scopes = await session.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      expect(locals).toBeDefined();
      const variables = await session.variables(locals!.handle, 20);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");

      const terminated = await service.terminate();
      expect(terminated.status).toBe("ok");
      expect(terminated.data?.target).toBe("detached");
      expect(() => process.kill(target.pid, 0)).not.toThrow();
    } finally {
      if (target.child.exitCode === null) {
        target.child.kill("SIGKILL");
        await new Promise<void>((resolve) => target.child.once("exit", () => resolve()));
      }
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
