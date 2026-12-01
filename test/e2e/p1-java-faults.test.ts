import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { startJdtls } from "../../src/platform/jdtls.js";

const root = fileURLToPath(new URL("../../fixtures/java", import.meta.url));
const jdtlsHome = process.env.PI_DAP_JDTLS_HOME ?? fileURLToPath(new URL("../../.tools/jdtls", import.meta.url));
const javaDebugPlugin = process.env.PI_DAP_JAVA_DEBUG ?? fileURLToPath(new URL("../../.tools/java-debug/extension/server/com.microsoft.java.debug.plugin-0.53.2.jar", import.meta.url));
const javaHome = process.env.PI_DAP_JAVA_HOME ?? "/Users/jackice/.local/share/mise/installs/java/temurin-25";
const java17 = "/Users/jackice/.local/share/mise/installs/java/temurin-17";

function service(config: DapConfig): DebugService {
  return new DebugService({
    owner: "java-faults",
    root,
    agentDir: root,
    trusted: true,
    config,
    resolver: new AdapterResolver({ env: process.env, pathDirs: [] }),
    policy: new DebugPolicy(),
  });
}

const profile = { request: "launch" as const, adapter: "java" as const, mainClass: "com.example.App", classPaths: ["out"], sourcePaths: ["src"], cwd: root };

describe.runIf(existsSync(jdtlsHome) && existsSync(javaDebugPlugin))("P1 Java faults", () => {
  it("rejects missing jdtlsHome/javaDebugPlugin", async () => {
    const missingHome = await service({ profiles: { app: profile } }).launch({ action: "launch", profile: "app" });
    expect(missingHome.status).toBe("unavailable");
    expect(missingHome.code).toBe("E_JDTLS");
    const missingPlugin = await service({
      java: { jdtlsHome, javaDebugPlugin: join(root, "missing.jar"), javaHome },
      profiles: { app: profile },
    }).launch({ action: "launch", profile: "app" });
    expect(missingPlugin.status).toBe("unavailable");
    expect(missingPlugin.code).toBe("E_JAVA_DEBUG");
  });

  it("isolates JDT LS data directories per workspace", async () => {
    const base = await mkdtemp(join(tmpdir(), "pi-dap-java-isolation-"));
    const firstRoot = join(base, "a");
    const secondRoot = join(base, "b");
    await mkdir(firstRoot, { recursive: true });
    await mkdir(secondRoot, { recursive: true });
    const dataDir = join(base, "data");
    try {
      const first = await startJdtls({ root: firstRoot, agentDir: base, config: { jdtlsHome, javaDebugPlugin, javaHome, dataDir } });
      expect(first.ok, JSON.stringify(first)).toBe(true);
      if (!first.ok) return;
      const second = await startJdtls({ root: secondRoot, agentDir: base, config: { jdtlsHome, javaDebugPlugin, javaHome, dataDir } });
      expect(second.ok, JSON.stringify(second)).toBe(true);
      if (!second.ok) {
        await first.session.dispose();
        return;
      }
      expect(first.session.dataDir).not.toBe(second.session.dataDir);
      expect(existsSync(join(first.session.dataDir, ".metadata"))).toBe(true);
      expect(existsSync(join(second.session.dataDir, ".metadata"))).toBe(true);
      await first.session.dispose();
      await second.session.dispose();
    } finally {
      await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 60_000);

  it("rejects a JDK that cannot load JDT LS", async () => {
    if (!existsSync(join(java17, "bin", "java"))) return;
    const dataDir = await mkdtemp(join(tmpdir(), "pi-dap-java-jdk-"));
    try {
      const result = await service({
        java: { jdtlsHome, javaDebugPlugin, javaHome: java17, dataDir },
        profiles: { app: profile },
      }).launch({ action: "launch", profile: "app" });
      expect(result.status).toBe("unavailable");
      expect(result.code).toBe("E_JDTLS");
    } finally {
      await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
