import { execFile, spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export interface SpawnSpec {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
}

export interface ProcessExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface ProcessIdentity {
  uid: number;
  pid: number;
  startIdentity: string;
}

export class ManagedProcess {
  readonly child: ChildProcess;
  readonly pid: number;
  private exitPromise: Promise<ProcessExit>;
  private exited = false;
  private stderrBytes = 0;
  private readonly stderrChunks: string[] = [];
  private readonly maxStderrBytes: number;

  constructor(child: ChildProcess, pid: number, maxStderrBytes = 16 * 1024) {
    this.child = child;
    this.pid = pid;
    this.maxStderrBytes = maxStderrBytes;
    child.on("error", () => undefined);
    const exit = Promise.withResolvers<ProcessExit>();
    this.exitPromise = exit.promise;
    child.once("exit", (code, signal) => {
      this.exited = true;
      exit.resolve({ code, signal });
    });
    child.stderr?.on("data", (chunk: Buffer) => this.drainStderr(chunk));
  }

  get hasExited(): boolean {
    return this.exited;
  }

  get stderrTail(): string {
    return this.stderrChunks.join("");
  }

  isGroupAlive(): boolean {
    return processGroupAlive(this.pid);
  }

  signalGroup(signal: NodeJS.Signals): boolean {
    try {
      process.kill(-this.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  waitExit(timeoutMs: number): Promise<ProcessExit | undefined> {
    if (this.exited) return this.exitPromise;
    return Promise.race([this.exitPromise, delay(timeoutMs).then(() => undefined)]);
  }

  private drainStderr(chunk: Buffer): void {
    if (this.stderrBytes >= this.maxStderrBytes) return;
    const remaining = this.maxStderrBytes - this.stderrBytes;
    const slice = chunk.subarray(0, remaining);
    this.stderrBytes += slice.length;
    this.stderrChunks.push(slice.toString("utf8"));
  }
}

export function spawnManaged(spec: SpawnSpec): ManagedProcess {
  const child = spawn(spec.command, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
  });
  if (child.pid === undefined) {
    child.on("error", () => undefined);
    throw new Error(`failed to spawn ${spec.command}`);
  }
  return new ManagedProcess(child, child.pid);
}

export interface TerminateOptions {
  termTimeoutMs?: number;
  killTimeoutMs?: number;
  groupPollMs?: number;
}

export interface TerminateResult {
  clean: boolean;
  forced: boolean;
}

/** 先 SIGTERM 整个自有进程组，再 SIGKILL；返回是否确认回收。 */
export async function terminateProcessGroup(
  handle: ManagedProcess,
  options: TerminateOptions = {},
): Promise<TerminateResult> {
  const termTimeoutMs = options.termTimeoutMs ?? 2_000;
  const killTimeoutMs = options.killTimeoutMs ?? 1_000;
  const pollMs = options.groupPollMs ?? 25;

  if (!handle.isGroupAlive()) return { clean: true, forced: false };
  handle.signalGroup("SIGTERM");
  if (await waitGroupGone(handle, termTimeoutMs, pollMs)) return { clean: true, forced: false };

  handle.signalGroup("SIGKILL");
  const clean = await waitGroupGone(handle, killTimeoutMs, pollMs);
  return { clean, forced: true };
}

async function waitGroupGone(handle: ManagedProcess, timeoutMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!handle.isGroupAlive()) return true;
    if (Date.now() >= deadline) return false;
    await delay(pollMs);
  }
}

export function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }
}

const BASE_ENV = [
  "HOME",
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "SHELL",
  "JAVA_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "SYSTEMROOT",
  "PYTHONHOME",
  "PYTHONPATH",
  "GOROOT",
  "GOPATH",
  "CARGO_HOME",
  "RUSTUP_HOME",
] as const;

/** 只透传白名单环境变量，额外变量来自用户显式配置。 */
export function whitelistedEnv(
  source: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
  overrides: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of BASE_ENV) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra ?? {})) env[key] = value;
  return { ...env, ...overrides };
}

/** 读取进程启动身份用于 PID 复用核验；macOS/Linux 用 ps lstart。 */
export async function readProcessIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    process.kill(pid, 0);
  } catch {
    return undefined;
  }
  const [uid, started] = await Promise.all([readTargetUid(pid), readStartTime(pid)]);
  if (started === undefined || (uid === undefined && process.platform !== "win32")) return undefined;
  return { uid: uid ?? -1, pid, startIdentity: started };
}

async function readTargetUid(pid: number): Promise<number | undefined> {
  try {
    const { stdout } = await promisify(execFile)("/bin/ps", ["-o", "uid=", "-p", String(pid)], { timeout: 5_000 });
    const uid = Number(stdout.trim());
    return Number.isInteger(uid) ? uid : undefined;
  } catch {
    return undefined;
  }
}

async function readStartTime(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 5_000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface LoopbackListenerInfo {
  pid: number;
  uid: number;
  port: number;
}

/** 查询 loopback TCP 监听者，用于绑定 endpoint 身份；无法确认时返回空。 */
export async function readLoopbackListeners(port: number): Promise<LoopbackListenerInfo[]> {
  if (!Number.isInteger(port) || port <= 0) return [];
  try {
    const lsof = process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
    const { stdout } = await promisify(execFile)(
      lsof,
      ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpcun"],
      { timeout: 5_000 },
    );
    const listeners: LoopbackListenerInfo[] = [];
    let pid: number | undefined;
    let uid: number | undefined;
    for (const line of stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("u")) uid = Number(line.slice(1));
      else if (line.startsWith("n") && pid !== undefined && uid !== undefined) {
        listeners.push({ pid, uid, port });
        pid = undefined;
        uid = undefined;
      }
    }
    return listeners;
  } catch {
    return [];
  }
}
