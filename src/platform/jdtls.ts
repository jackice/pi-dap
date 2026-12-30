import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { LspClient } from "../protocol/lsp.js";
import { isAborted } from "./abort.js";
import { spawnManaged, terminateProcessGroup, whitelistedEnv, type ManagedProcess } from "./process.js";
import { readLoopbackListeners } from "./process.js";
import type { JavaConfig } from "../config.js";

export interface JdtlsOptions {
  root: string;
  agentDir: string;
  config: JavaConfig;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface JdtlsDisposeResult {
  clean: boolean;
  residual: string[];
}

export interface JdtlsSession {
  process: ManagedProcess;
  port: number;
  dataDir: string;
  dispose(): Promise<JdtlsDisposeResult>;
}

export type JdtlsResult =
  | { ok: true; session: JdtlsSession }
  | { ok: false; code: string; message: string; process?: ManagedProcess };

const STARTUP_TIMEOUT_MS = 45_000;

export async function startJdtls(options: JdtlsOptions): Promise<JdtlsResult> {
  if (isAborted(options.signal)) return { ok: false, code: "E_CANCELLED", message: "JDT LS startup cancelled" };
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
  if (isAborted(options.signal)) return { ok: false, code: "E_CANCELLED", message: "JDT LS startup cancelled" };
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
  if (isAborted(options.signal)) return { ok: false, code: "E_CANCELLED", message: "JDT LS startup cancelled" };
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
    const cleanup = await terminateProcessGroup(processHandle);
    if (!cleanup.clean) {
      return { ok: false, code: "E_CLEANUP_FAILED", message: "JDT LS stdio unavailable; process group still alive", process: processHandle };
    }
    if (isAborted(options.signal)) return { ok: false, code: "E_CANCELLED", message: "JDT LS startup cancelled", process: processHandle };
    return { ok: false, code: "E_JDTLS", message: "JDT LS stdio unavailable", process: processHandle };
  }
  const lsp = new LspClient(stdout, stdin);
  const rootUri = pathToFileURL(options.root).href;
  const deadline = Date.now() + (options.timeoutMs ?? STARTUP_TIMEOUT_MS);
  try {
    await abortable(
      lsp.request(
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
      ),
      options.signal,
    );
    if (isAborted(options.signal)) throw new Error("JDT LS startup cancelled");
    lsp.notify("initialized", {});
    await waitForReady(lsp, deadline, processHandle, options.signal);
    if (isAborted(options.signal)) throw new Error("JDT LS startup cancelled");
    const port = await abortable(
      lsp.request<number>(
        "workspace/executeCommand",
        { command: "vscode.java.startDebugSession", arguments: [] },
        Math.max(1, deadline - Date.now()),
      ),
      options.signal,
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
          const result = await terminateProcessGroup(processHandle, { termTimeoutMs: 2_000, killTimeoutMs: 2_000 });
          if (result.clean) return { clean: true, residual: [] };
          return {
            clean: false,
            residual: [`JDT LS process group ${processHandle.pid} is still alive`],
          };
        },
      },
    };
  } catch (error) {
    lsp.dispose();
    const cleanup = await terminateProcessGroup(processHandle, { termTimeoutMs: 1_000, killTimeoutMs: 1_000 });
    if (!cleanup.clean) {
      return {
        ok: false,
        code: "E_CLEANUP_FAILED",
        message: `JDT LS cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        process: processHandle,
      };
    }
    if (isAborted(options.signal)) {
      return { ok: false, code: "E_CANCELLED", message: "JDT LS startup cancelled", process: processHandle };
    }
    return {
      ok: false,
      code: "E_JDTLS",
      message: error instanceof Error ? error.message : String(error),
      process: processHandle,
    };
  }
}

async function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (isAborted(signal)) throw new Error("JDT LS startup cancelled");
  const aborted = Promise.withResolvers<never>();
  const onAbort = (): void => aborted.reject(new Error("JDT LS startup cancelled"));
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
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

async function waitForReady(
  lsp: LspClient,
  deadline: number,
  processHandle: ManagedProcess,
  signal?: AbortSignal,
): Promise<void> {
  if (isAborted(signal)) throw new Error("JDT LS startup cancelled");
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onReady = (params: unknown): void => {
    if (typeof params === "object" && params !== null && Reflect.get(params, "type") === "ServiceReady") {
      finish();
      resolve();
    }
  };
  const off = lsp.onNotification("language/status", onReady);
  const onAbort = (): void => {
    finish();
    reject(new Error("JDT LS startup cancelled"));
  };
  const finish = (): void => {
    clearTimeout(timer);
    off();
    signal?.removeEventListener("abort", onAbort);
  };
  const timer = setTimeout(() => {
    finish();
    reject(new Error(processHandle.hasExited ? `JDT LS exited: ${processHandle.stderrTail.slice(0, 300)}` : "JDT LS did not become ready"));
  }, Math.max(1, deadline - Date.now()));
  timer.unref?.();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    await promise;
  } finally {
    finish();
  }
}
