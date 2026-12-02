import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";

const jdtlsHome = process.env.PI_DAP_JDTLS_HOME ?? fileURLToPath(new URL("../../.tools/jdtls", import.meta.url));
const javaDebugPlugin = process.env.PI_DAP_JAVA_DEBUG ?? fileURLToPath(new URL("../../.tools/java-debug/extension/server/com.microsoft.java.debug.plugin-0.53.2.jar", import.meta.url));
const javaHome = process.env.PI_DAP_JAVA_HOME ?? "/Users/jackice/.local/share/mise/installs/java/temurin-25";
const mvn = process.env.PI_DAP_MVN ?? "mvn";
const hasMvn = process.env.PI_DAP_MVN === undefined ? spawnSync("mvn", ["-v"]).status === 0 : existsSync(mvn);
const gradle = process.env.PI_DAP_GRADLE ?? "/Users/jackice/.local/share/mise/installs/gradle/9.9.3/gradle-9.9.3/bin/gradle";
const baseReady = existsSync(jdtlsHome) && existsSync(javaDebugPlugin) && existsSync(join(javaHome, "bin", "javac"));

async function launchAndVerify(root: string, classPath: string): Promise<void> {
  const source = join(root, "src", "main", "java", "com", "example", "App.java");
  const dataDir = await mkdtemp(join(tmpdir(), "pi-dap-java-build-"));
  const config: DapConfig = {
    startupTimeoutMs: 120_000,
    java: { jdtlsHome, javaDebugPlugin, javaHome, dataDir },
    profiles: {
      app: { request: "launch", adapter: "java", mainClass: "com.example.App", classPaths: [classPath], sourcePaths: [join(root, "src", "main", "java")], cwd: root },
    },
  };
  const service = new DebugService({
    owner: "p1-java-build",
    root,
    agentDir: root,
    trusted: true,
    config,
    resolver: new AdapterResolver({ env: process.env, pathDirs: [] }),
    policy: new DebugPolicy(),
  });
  try {
    const launched = await service.launch({ action: "launch", profile: "app", breakpoints: [{ file: source, line: 5 }] });
    expect(launched.status, JSON.stringify(launched)).toBe("ok");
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
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe.runIf(baseReady && hasMvn)("P1 Java Maven fixture", () => {
  it("builds with Maven and debugs target/classes", async () => {
    const root = fileURLToPath(new URL("../../fixtures/java-maven", import.meta.url));
    cleanGenerated(root, [".project", ".classpath", ".settings", ".factorypath", "target"]);
    execFileSync(mvn, ["-q", "-DskipTests", "compile"], {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, JAVA_HOME: javaHome, PATH: `${join(javaHome, "bin")}:${process.env.PATH ?? ""}` },
    });
    await launchAndVerify(root, join(root, "target", "classes"));
  }, 180_000);
});

describe.runIf(baseReady && existsSync(gradle))("P1 Java Gradle fixture", () => {
  it("builds with Gradle and debugs build/classes/java/main", async () => {
    const root = fileURLToPath(new URL("../../fixtures/java-gradle", import.meta.url));
    cleanGenerated(root, [".project", ".classpath", ".settings", ".gradle", "build", "bin"]);
    execFileSync(gradle, ["--no-daemon", "-q", "build", "-x", "test"], {
      cwd: root,
      stdio: "inherit",
      env: { ...process.env, JAVA_HOME: javaHome, PATH: `${join(javaHome, "bin")}:${process.env.PATH ?? ""}` },
    });
    await launchAndVerify(root, join(root, "build", "classes", "java", "main"));
  }, 240_000);
});

function cleanGenerated(root: string, names: readonly string[]): void {
  for (const name of names) rmSync(join(root, name), { recursive: true, force: true });
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
