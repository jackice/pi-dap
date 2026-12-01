import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { readProcessIdentity } from "../../src/platform/process.js";

const root = fileURLToPath(new URL("../../fixtures/python", import.meta.url));
const python = join(root, ".venv", "bin", "python");
const target = join(root, "attach_target.py");

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error("no port"));
      else resolve(address.port);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function startTarget(): Promise<{ child: ChildProcess; pid: number; port: number }> {
  const port = await freePort();
  const child = spawn(python, ["-Xfrozen_modules=off", target, String(port)], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  const line = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("target did not become ready")), 20_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (text.includes("READY")) {
        clearTimeout(timer);
        resolve(text);
      }
    });
    child.stderr?.on("data", () => {
      // debugpy 会输出 frozen modules 警告，不应以 stderr 判定启动失败。
    });
  });
  const match = /READY (\d+) (\d+)/.exec(line);
  if (match === null) throw new Error(`unexpected target output: ${line}`);
  return { child, pid: Number(match[1]), port: Number(match[2]) };
}

async function stopTarget(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
}

describe("python controlled attach", () => {
  it("binds listener identity, detaches without killing the external target", async () => {
    const external = await startTarget();
    const identity = await readProcessIdentity(external.pid);
    expect(identity).toBeDefined();

    const config: DapConfig = {
      adapters: { python: { command: [python, "-m", "debugpy.adapter"] } },
      profiles: {
        target: {
          request: "attach",
          adapter: "python",
          host: "127.0.0.1",
          port: external.port,
          listen: true,
          targetIdentity: identity!,
          connectionRef: "fixture-target",
        },
      },
      preauthorizations: [
        {
          action: "attach",
          workspaceRoot: root,
          profile: "target",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          targetIdentity: identity!,
          connectionRef: "fixture-target",
        },
      ],
    };
    const service = new DebugService({
      owner: "attach-e2e",
      root,
      agentDir: root,
      trusted: true,
      config,
      resolver: new AdapterResolver({
        env: process.env,
        pathDirs: [],
        overrides: { python: { command: [python, "-m", "debugpy.adapter"] } },
      }),
      policy: new DebugPolicy(),
    });
    try {
      const attached = await service.attach(
        {
          action: "attach",
          profile: "target",
          breakpoints: [{ file: target, line: 9 }],
        },
        { mode: "preauthorized" },
      );
      expect(attached.status, JSON.stringify(attached)).toBe("ok");
      const session = service.session!;
      await waitUntil(() => session.state === "stopped", 15_000);
      const threads = await session.getThreads();
      const thread = threads.data?.[0];
      expect(thread).toBeDefined();
      const stack = await session.stackTrace(thread!.id, 3);
      const top = stack.data?.[0];
      expect(top?.location?.line).toBe(9);
      const scopes = await session.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      const variables = await session.variables(locals!.handle, 20);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");

      const terminated = await service.terminate();
      expect(terminated.status).toBe("ok");
      expect(terminated.data?.target).toBe("detached");
      await waitUntil(() => {
        try {
          process.kill(external.pid, 0);
          return true;
        } catch {
          return false;
        }
      }, 5_000);
    } finally {
      await stopTarget(external.child);
    }
  }, 120_000);
});

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
