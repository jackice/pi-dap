import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { readLoopbackListeners, readProcessIdentity } from "../../src/platform/process.js";

const root = fileURLToPath(new URL("../../fixtures/java", import.meta.url));
const source = join(root, "src", "com", "example", "Target.java");
const jdtlsHome = process.env.PI_DAP_JDTLS_HOME ?? fileURLToPath(new URL("../../.tools/jdtls", import.meta.url));
const javaDebugPlugin = process.env.PI_DAP_JAVA_DEBUG ?? fileURLToPath(new URL("../../.tools/java-debug/extension/server/com.microsoft.java.debug.plugin-0.53.2.jar", import.meta.url));
const javaHome = process.env.PI_DAP_JAVA_HOME ?? "/Users/jackice/.local/share/mise/installs/java/temurin-25";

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

async function startTarget(out: string): Promise<{ child: ChildProcess; pid: number; port: number }> {
  const port = await freePort();
  const child = spawn(
    join(javaHome, "bin", "java"),
    [
      `-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:${port}`,
      "-cp",
      out,
      "com.example.Target",
    ],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
  );
  return { child, pid: child.pid!, port };
}

describe.runIf(existsSync(jdtlsHome) && existsSync(javaDebugPlugin) && existsSync(join(javaHome, "bin", "javac")))("P1 Java JDWP attach", () => {
  it("attaches to a suspended JDWP target and leaves it alive", async () => {
    const out = await mkdtemp(join(tmpdir(), "pi-dap-java-attach-out-"));
    execFileSync(join(javaHome, "bin", "javac"), ["-g", "-d", out, source], { stdio: "inherit" });
    const target = await startTarget(out);
    const identity = await readProcessIdentity(target.pid);
    expect(identity).toBeDefined();
    let listener = false;
    const deadline = Date.now() + 5_000;
    while (!listener && Date.now() < deadline) {
      const listeners = await readLoopbackListeners(target.port);
      listener = listeners.some((entry) => entry.pid === target.pid);
      if (!listener) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(listener).toBe(true);
    const dataDir = await mkdtemp(join(tmpdir(), "pi-dap-java-attach-data-"));
    const config: DapConfig = {
      java: { jdtlsHome, javaDebugPlugin, javaHome, dataDir },
      profiles: {
        target: {
          request: "attach",
          adapter: "java",
          host: "127.0.0.1",
          port: target.port,
          targetIdentity: identity!,
          listenerIdentity: identity!,
          connectionRef: "java-attach-fixture",
          sourcePaths: [join(root, "src")],
        },
      },
      preauthorizations: [
        {
          action: "attach",
          workspaceRoot: root,
          profile: "target",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          targetIdentity: identity!,
          listenerIdentity: identity!,
          connectionRef: "java-attach-fixture",
        },
      ],
    };
    const service = new DebugService({
      owner: "p1-java-attach",
      root,
      agentDir: root,
      trusted: true,
      config,
      resolver: new AdapterResolver({ env: process.env, pathDirs: [] }),
      policy: new DebugPolicy(),
    });
    try {
      const attached = await service.attach(
        { action: "attach", profile: "target", breakpoints: [{ file: source, line: 5 }] },
        { mode: "preauthorized" },
      );
      expect(attached.status, JSON.stringify(attached)).toBe("ok");
      const session = service.session!;
      await waitUntil(() => session.state === "stopped", 30_000);
      const threads = await session.getThreads();
      const thread = threads.data?.find((entry) => entry.stopped === "stopped") ?? threads.data?.[0];
      expect(thread).toBeDefined();
      await session.resume("continue", thread!.id);
      await waitUntil(() => session.state === "stopped" && (session.snapshot().stopReason ?? "").includes("breakpoint"), 30_000);
      const stack = await session.stackTrace(thread!.id, 5);
      const top = stack.data?.find((frame) => frame.location !== undefined) ?? stack.data?.[0];
      expect(top?.location?.path).toBe(source);
      expect(top?.location?.line).toBe(5);
      const scopes = await session.scopes(top!.handle);
      const locals = scopes.data?.find((scope) => scope.name.toLowerCase().includes("local"));
      expect(locals).toBeDefined();
      const variables = await session.variables(locals!.handle, 20);
      const values = Object.fromEntries((variables.data ?? []).map((variable) => [variable.name, variable.value]));
      expect(values["a"]).toBe("2");
      expect(values["b"]).toBe("3");
      const terminated = await service.terminate();
      expect(terminated.status).toBe("ok");
      expect(() => process.kill(target.pid, 0)).not.toThrow();
    } finally {
      if (target.child.exitCode === null) {
        target.child.kill("SIGKILL");
        await new Promise<void>((resolve) => target.child.once("exit", () => resolve()));
      }
      await rm(out, { recursive: true, force: true });
      await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 180_000);
});

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
