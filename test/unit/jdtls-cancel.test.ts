import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startJdtls } from "../../src/platform/jdtls.js";

function configDirectory(): string {
  if (process.platform === "darwin") return process.arch === "arm64" ? "config_mac_arm" : "config_mac";
  if (process.platform === "linux") return process.arch === "arm64" ? "config_linux_arm" : "config_linux";
  return "config_win";
}

describe("JDT LS cancellation", () => {
  it("aborts startup and reaps the process group", async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-dap-jdtls-cancel-"));
    const home = join(root, "jdtls");
    const agentDir = join(root, "agent");
    const javaHome = join(root, "jdk");
    const plugin = join(root, "java-debug.jar");
    try {
      await mkdir(join(home, "plugins"), { recursive: true });
      await writeFile(join(home, "plugins", "org.eclipse.equinox.launcher_1.0.0.jar"), "", "utf8");
      await mkdir(join(home, configDirectory()), { recursive: true });
      await writeFile(join(home, configDirectory(), "config.ini"), "osgi.bundles=\n", "utf8");
      await writeFile(plugin, "", "utf8");
      await mkdir(join(javaHome, "bin"), { recursive: true });
      const java = join(javaHome, "bin", "java");
      await writeFile(java, "#!/usr/bin/env node\nsetInterval(() => {}, 1000);\n", "utf8");
      await chmod(java, 0o755);

      const controller = new AbortController();
      const startedAt = Date.now();
      const pending = startJdtls({
        root,
        agentDir,
        config: { jdtlsHome: home, javaDebugPlugin: plugin, javaHome },
        timeoutMs: 5_000,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 100);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.code).toBe("E_CANCELLED");
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      if (result.process !== undefined) {
        expect(result.process.isGroupAlive()).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);
});
