import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { readProcessIdentity } from "../../src/platform/process.js";

const goRoot = fileURLToPath(new URL("../../fixtures/go", import.meta.url));
const source = join(goRoot, "attach_target", "main.go");
const goBinary = process.env.PI_DAP_GO ?? "go";
const dlv = process.env.PI_DAP_DLV ?? "dlv";
const lldbDap = process.env.PI_DAP_LLDB ?? "lldb-dap";
const rustRoot = fileURLToPath(new URL("../../fixtures/rust", import.meta.url));

async function startTarget(): Promise<{ child: ChildProcess; pid: number }> {
  const dir = await mkdtemp(join(tmpdir(), "pi-dap-go-attach-"));
  const binary = join(dir, "attach-target");
  // PID attach requires a debug build; optimized builds inline compute and have no line 10 statement.
  execFileSync(goBinary, ["build", "-gcflags=all=-N -l", "-o", binary, source], { cwd: goRoot, stdio: "inherit" });
  const child = spawn(binary, [], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  const pid = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("target did not start")), 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      const match = /READY (\d+)/.exec(chunk.toString("utf8"));
      if (match !== null) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  return { child, pid };
}

describe.runIf(process.platform === "linux" || process.env.PI_DAP_P1_ATTACH === "1")("P1 Go PID attach", () => {
  it("attaches by PID, hits a breakpoint and detaches without killing the target", async () => {
    const target = await startTarget();
    const identity = await readProcessIdentity(target.pid);
    expect(identity).toBeDefined();
    const config: DapConfig = {
      adapters: { go: { command: [dlv, "dap"] } },
      profiles: {
        pid: {
          request: "attach",
          adapter: "go",
          pid: target.pid,
          targetIdentity: identity!,
          connectionRef: "go-attach-fixture",
        },
      },
      preauthorizations: [
        {
          action: "attach",
          workspaceRoot: goRoot,
          profile: "pid",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          targetIdentity: identity!,
          connectionRef: "go-attach-fixture",
        },
      ],
    };
    const service = new DebugService({
      owner: "p1-go",
      root: goRoot,
      agentDir: goRoot,
      trusted: true,
      config,
      resolver: new AdapterResolver({
        env: process.env,
        pathDirs: [],
        overrides: { go: { command: [dlv, "dap"] } },
      }),
      policy: new DebugPolicy(),
    });
    try {
      const attached = await service.attach(
        { action: "attach", profile: "pid", breakpoints: [{ file: source, line: 10 }] },
        { mode: "preauthorized" },
      );
      expect(attached.status, JSON.stringify(attached)).toBe("ok");
      const session = service.session!;
      const threads = await session.getThreads();
      const thread = threads.data?.[0];
      expect(thread).toBeDefined();
      const paused = await session.resume("pause", thread!.id);
      expect(paused.status, JSON.stringify(paused)).toBe("ok");
      const synced = await session.syncBreakpoints(source);
      expect(synced.status, JSON.stringify(synced)).toBe("ok");
      const resumed = await session.resume("continue", thread!.id);
      expect(resumed.status, JSON.stringify(resumed)).toBe("ok");
      await waitUntil(() => session.state === "stopped" && (session.snapshot().stopReason ?? "").includes("breakpoint"), 15_000);
      const stack = await session.stackTrace(thread!.id, 5);
      const top = stack.data?.[0];
      expect(top?.location?.line).toBe(10);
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

async function startRustTarget(): Promise<{ child: ChildProcess; pid: number }> {
  execFileSync("cargo", ["build", "--bin", "attach"], { cwd: rustRoot, stdio: "inherit" });
  const binary = join(rustRoot, "target", "debug", "attach");
  const child = spawn(binary, [], { cwd: rustRoot, stdio: ["ignore", "pipe", "pipe"] });
  const pid = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("rust target did not start")), 10_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      const match = /READY (\d+)/.exec(chunk.toString("utf8"));
      if (match !== null) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
  });
  return { child, pid };
}

describe.runIf(process.platform === "linux" || process.env.PI_DAP_P1_ATTACH === "1")("P1 Rust PID attach", () => {
  it("attaches by PID with lldb-dap and leaves the target alive", async () => {
    const target = await startRustTarget();
    const identity = await readProcessIdentity(target.pid);
    expect(identity).toBeDefined();
    const sourceFile = join(rustRoot, "src", "bin", "attach.rs");
    const config: DapConfig = {
      adapters: { rust: { command: [lldbDap] } },
      profiles: {
        pid: { request: "attach", adapter: "rust", pid: target.pid, targetIdentity: identity!, connectionRef: "rust-attach-fixture" },
      },
      preauthorizations: [
        {
          action: "attach",
          workspaceRoot: rustRoot,
          profile: "pid",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          targetIdentity: identity!,
          connectionRef: "rust-attach-fixture",
        },
      ],
    };
    const service = new DebugService({
      owner: "p1-rust",
      root: rustRoot,
      agentDir: rustRoot,
      trusted: true,
      config,
      resolver: new AdapterResolver({ env: process.env, pathDirs: [], overrides: { rust: { command: [lldbDap] } } }),
      policy: new DebugPolicy(),
    });
    try {
      const attached = await service.attach(
        { action: "attach", profile: "pid", breakpoints: [{ file: sourceFile, line: 4 }] },
        { mode: "preauthorized" },
      );
      expect(attached.status, JSON.stringify(attached)).toBe("ok");
      const session = service.session!;
      const threads = await session.getThreads();
      const thread = threads.data?.[0];
      expect(thread).toBeDefined();
      const paused = await session.resume("pause", thread!.id);
      expect(paused.status, JSON.stringify(paused)).toBe("ok");
      await session.syncBreakpoints(sourceFile);
      await session.resume("continue", thread!.id);
      await waitUntil(() => session.state === "stopped" && (session.snapshot().stopReason ?? "").includes("breakpoint"), 15_000);
      const stack = await session.stackTrace(thread!.id, 5);
      const top = stack.data?.[0];
      expect(top?.location?.path).toBe(sourceFile);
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
