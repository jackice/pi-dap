import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient } from "../protocol/lsp.js";
import { spawnManaged, terminateProcessGroup, whitelistedEnv, type ManagedProcess } from "./process.js";
import { readLoopbackListeners } from "./process.js";
import type { JavaConfig } from "../config.js";

export interface JdtlsOptions {
  root: string;
  agentDir: string;
  config: JavaConfig;
  timeoutMs?: number;
}

export interface JdtlsSession {
  process: ManagedProcess;
  port: number;
  dataDir: string;
  dispose(): Promise<void>;
}

export type JdtlsResult =
  | { ok: true; session: JdtlsSession }
  | { ok: false; code: string; message: string; process?: ManagedProcess };

const STARTUP_TIMEOUT_MS = 45_000;

export async function startJdtls(options: JdtlsOptions): Promise<JdtlsResult> {
  const home = options.config.jdtlsHome;
  if (home === undefined || !existsSync(home)) {
    return { ok: false, code: "E_JDTLS", message: "java.jdtlsHome is not configured or does not exist" };
  }
  const debugPlugin = options.config.javaDebugPlugin;
  if (debugPlugin === undefined || !existsSync(debugPlugin)) {
    return { ok: false, code: "E_JAVA_DEBUG", message: "java.javaDebugPlugin is not configured or does not exist" };
  }
  const launcher = await findLauncher(home);
  if (launcher === undefined) return { ok: false, code: "E_JDTLS", message: "JDT LS launcher jar not found" };
  const configSource = join(home, configDirectory());
  if (!existsSync(configSource)) {
    return { ok: false, code: "E_JDTLS", message: `JDT LS config directory not found: ${configSource}` };
  }
  const java = options.config.javaHome === undefined ? "java" : join(options.config.javaHome, "bin", "java");
  const hash = createHash("sha256").update(options.root).digest("hex").slice(0, 16);
  const dataRoot = options.config.dataDir ?? join(options.agentDir, "java-workspace");
  const dataDir = join(dataRoot, hash);
  const configDir = join(dataDir, "config");
  try {
    await mkdir(dataDir, { recursive: true });
    await cp(configSource, configDir, { recursive: true, force: true });
    await patchBundles(join(configDir, "config.ini"), debugPlugin);
  } catch (error) {
    return { ok: false, code: "E_JDTLS", message: `cannot prepare JDT LS data dir: ${String(error)}` };
  }
  const args = [
    "-Declipse.application=org.eclipse.jdt.ls.core.id1",
    "-Dosgi.bundles.defaultStartLevel=4",
    "-Declipse.product=org.eclipse.jdt.ls.core.product",
    "-Dlog.level=ERROR",
    ...(options.config.vmArgs ?? []),
    "-jar",
    launcher,
    "-configuration",
    configDir,
    "-data",
    dataDir,
  ];
  let processHandle: ManagedProcess;
  try {
    processHandle = spawnManaged({
      command: java,
      args,
      cwd: options.root,
      env: whitelistedEnv(process.env, undefined, options.config.javaHome === undefined ? {} : { JAVA_HOME: options.config.javaHome }),
    });
  } catch (error) {
    return { ok: false, code: "E_JDTLS", message: error instanceof Error ? error.message : String(error) };
  }
  const stdin = processHandle.child.stdin;
  const stdout = processHandle.child.stdout;
  if (stdin === null || stdout === null) {
    await terminateProcessGroup(processHandle);
    return { ok: false, code: "E_JDTLS", message: "JDT LS stdio unavailable", process: processHandle };
  }
  const lsp = new LspClient(stdout, stdin);
  const rootUri = pathToFileURL(options.root).href;
  const deadline = Date.now() + (options.timeoutMs ?? STARTUP_TIMEOUT_MS);
  try {
    await lsp.request(
      "initialize",
      {
        processId: process.pid,
        rootUri,
        rootPath: options.root,
        capabilities: {},
        workspaceFolders: [{ uri: rootUri, name: "workspace" }],
        initializationOptions: {
          workspaceFolders: true,
          settings: {
            java: {
              import: {
                gradle: { enabled: false },
                maven: { enabled: false },
              },
            },
          },
        },
      },
      Math.max(1, deadline - Date.now()),
    );
    lsp.notify("initialized", {});
    await waitForReady(lsp, deadline, processHandle);
    const port = await lsp.request<number>(
      "workspace/executeCommand",
      { command: "vscode.java.startDebugSession", arguments: [] },
      Math.max(1, deadline - Date.now()),
    );
    if (typeof port !== "number" || !Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error("java-debug returned an invalid port");
    }
    const listeners = await readLoopbackListeners(port);
    if (!listeners.some((entry) => entry.pid === processHandle.pid)) {
      throw new Error("java-debug endpoint is not owned by the JDT LS process");
    }
    return {
      ok: true,
      session: {
        process: processHandle,
        port,
        dataDir,
        dispose: async () => {
          try {
            await lsp.request("shutdown", null, 2_000);
            lsp.notify("exit", null);
          } catch {
            // 关闭流程失败时仍回收自有进程组。
          }
          lsp.dispose();
          await terminateProcessGroup(processHandle, { termTimeoutMs: 2_000, killTimeoutMs: 2_000 });
        },
      },
    };
  } catch (error) {
    lsp.dispose();
    await terminateProcessGroup(processHandle, { termTimeoutMs: 1_000, killTimeoutMs: 1_000 });
    return {
      ok: false,
      code: "E_JDTLS",
      message: error instanceof Error ? error.message : String(error),
      process: processHandle,
    };
  }
}

async function findLauncher(home: string): Promise<string | undefined> {
  const plugins = join(home, "plugins");
  try {
    const entries = await readdir(plugins);
    const launcher = entries.find((entry) => entry.startsWith("org.eclipse.equinox.launcher_") && entry.endsWith(".jar"));
    return launcher === undefined ? undefined : join(plugins, launcher);
  } catch {
    return undefined;
  }
}

function configDirectory(): string {
  if (process.platform === "darwin") return process.arch === "arm64" ? "config_mac_arm" : "config_mac";
  if (process.platform === "linux") return process.arch === "arm64" ? "config_linux_arm" : "config_linux";
  return "config_win";
}

async function patchBundles(configIni: string, debugPlugin: string): Promise<void> {
  const text = await readFile(configIni, "utf8");
  if (text.includes(debugPlugin)) return;
  const entry = `reference\\:file\\:${debugPlugin}@4`;
  const lines = text.split("\n");
  const index = lines.findIndex((line) => line.startsWith("osgi.bundles="));
  if (index === -1) throw new Error("config.ini has no osgi.bundles entry");
  lines[index] = `${lines[index]},${entry}`;
  await writeFile(configIni, lines.join("\n"), "utf8");
}

async function waitForReady(lsp: LspClient, deadline: number, processHandle: ManagedProcess): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const off = lsp.onNotification("language/status", (params) => {
    if (typeof params === "object" && params !== null && Reflect.get(params, "type") === "ServiceReady") {
      off();
      resolve();
    }
  });
  const timer = setTimeout(() => {
    off();
    reject(new Error(processHandle.hasExited ? `JDT LS exited: ${processHandle.stderrTail.slice(0, 300)}` : "JDT LS did not become ready"));
  }, Math.max(1, deadline - Date.now()));
  timer.unref?.();
  try {
    await promise;
  } finally {
    clearTimeout(timer);
  }
}
