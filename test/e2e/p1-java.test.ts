import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";

const root = fileURLToPath(new URL("../../fixtures/java", import.meta.url));
const source = join(root, "src", "com", "example", "App.java");
const jdtlsHome = process.env.PI_DAP_JDTLS_HOME ?? fileURLToPath(new URL("../../.tools/jdtls", import.meta.url));
const javaDebugPlugin = process.env.PI_DAP_JAVA_DEBUG ?? fileURLToPath(new URL("../../.tools/java-debug/extension/server/com.microsoft.java.debug.plugin-0.53.2.jar", import.meta.url));
const javaHome = process.env.PI_DAP_JAVA_HOME ?? "/Users/jackice/.local/share/mise/installs/java/temurin-25";

describe.runIf(existsSync(jdtlsHome) && existsSync(javaDebugPlugin) && existsSync(join(javaHome, "bin", "javac")))("P1 Java launch via JDT LS", () => {
  it("starts JDT LS, launches, hits a breakpoint, exposes locals and cleans up", async () => {
    const out = await mkdtemp(join(tmpdir(), "pi-dap-java-out-"));
    execFileSync(join(javaHome, "bin", "javac"), ["-g", "-d", out, source], { stdio: "inherit" });
    const dataDir = await mkdtemp(join(tmpdir(), "pi-dap-java-data-"));
    const config: DapConfig = {
      java: { jdtlsHome, javaDebugPlugin, javaHome, dataDir },
      profiles: {
        app: {
          request: "launch",
          adapter: "java",
          mainClass: "com.example.App",
          classPaths: [out],
          sourcePaths: [join(root, "src")],
          cwd: root,
        },
      },
    };
    const service = new DebugService({
      owner: "p1-java",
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
