import { createServer } from "node:net";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import type { JdtlsResult } from "../../src/platform/jdtls.js";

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

describe("Java port failure", () => {
  it("rejects and disposes JDT LS when its DAP endpoint is unreachable", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-java-port-")));
    const port = await freePort();
    let disposed = false;
    let receivedTimeout: number | undefined;
    const fake: JdtlsResult = {
      ok: true,
      session: {
        port,
        dataDir: "",
        process: { pid: 999_999, hasExited: true, stderrTail: "" } as never,
        dispose: async () => {
          disposed = true;
        },
      },
    };
    const config: DapConfig = {
      startupTimeoutMs: 120_000,
      java: { jdtlsHome: "/tmp", javaDebugPlugin: "/tmp/plugin.jar" },
      profiles: { app: { request: "launch", adapter: "java", mainClass: "com.example.App", classPaths: ["out"] } },
    };
    const service = new DebugService({
      owner: "java-port",
      root,
      agentDir: root,
      trusted: true,
      config,
      resolver: new AdapterResolver({ env: process.env, pathDirs: [] }),
      policy: new DebugPolicy(),
      startJdtls: async (options) => {
        receivedTimeout = options.timeoutMs;
        return fake;
      },
    });
    const result = await service.launch({ action: "launch", profile: "app" });
    expect(result.status).toBe("unavailable");
    expect(result.code).toBe("E_JDTLS");
    expect(disposed).toBe(true);
    expect(receivedTimeout).toBe(120_000);
  }, 20_000);
});
