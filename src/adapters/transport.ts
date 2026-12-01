import { DapClient, streamsTransport } from "../protocol/client.js";
import { connectLoopback, createLoopbackListener, parseLoopbackEndpoint } from "../platform/socket.js";
import { spawnManaged, whitelistedEnv, type ManagedProcess } from "../platform/process.js";
import type { ResolvedAdapter } from "./resolve.js";
import { adapterFor, type AdapterDescriptor } from "./registry.js";

export interface AdapterLaunchOptions {
  cwd: string;
  env?: Record<string, string>;
  endpointTimeoutMs?: number;
  socketReadyTimeoutMs?: number;
}

export interface EstablishedConnection {
  client: DapClient;
  process?: ManagedProcess;
  endpoint?: { host: string; port: number };
  descriptor: AdapterDescriptor;
}

export type EstablishResult =
  | { ok: true; connection: EstablishedConnection }
  | { ok: false; code: string; message: string; process?: ManagedProcess };

export async function establishConnection(
  adapter: ResolvedAdapter,
  options: AdapterLaunchOptions,
): Promise<EstablishResult> {
  const descriptor = adapterFor(adapter.id);
  if (descriptor.connectMode === "stdio") return establishStdio(adapter, descriptor, options);
  return establishTcp(adapter, descriptor, options);
}

function establishStdio(
  adapter: ResolvedAdapter,
  descriptor: AdapterDescriptor,
  options: AdapterLaunchOptions,
): EstablishResult {
  const [command, ...args] = adapter.command;
  if (command === undefined) return { ok: false, code: "E_ADAPTER", message: "adapter command is empty" };
  let processHandle: ManagedProcess;
  try {
    processHandle = spawnManaged({
      command,
      args,
      cwd: options.cwd,
      env: whitelistedEnv(process.env, options.env),
    });
  } catch (error) {
    return { ok: false, code: "E_ADAPTER", message: error instanceof Error ? error.message : String(error) };
  }
  const stdin = processHandle.child.stdin;
  const stdout = processHandle.child.stdout;
  if (stdin === null || stdout === null) {
    void processHandle.signalGroup("SIGTERM");
    return { ok: false, code: "E_ADAPTER", message: "adapter stdio is unavailable", process: processHandle };
  }
  const client = new DapClient(streamsTransport(stdout, stdin, () => stdin.end()));
  return { ok: true, connection: { client, process: processHandle, descriptor } };
}

async function establishTcp(
  adapter: ResolvedAdapter,
  descriptor: AdapterDescriptor,
  options: AdapterLaunchOptions,
): Promise<EstablishResult> {
  const [command, ...args] = adapter.command;
  if (command === undefined) return { ok: false, code: "E_ADAPTER", message: "adapter command is empty" };
  const baseArgs = stripListenArgs(args);
  let lastError = "adapter did not report a DAP endpoint";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const requestedPort = attempt === 0 ? 0 : await pickFreePort();
    let processHandle: ManagedProcess;
    try {
      processHandle = spawnManaged({
        command,
        args: descriptor.tcpArgs?.(baseArgs, requestedPort) ?? [...baseArgs, `--listen=127.0.0.1:${requestedPort}`],
        cwd: options.cwd,
        env: whitelistedEnv(process.env, options.env),
      });
    } catch (error) {
      return { ok: false, code: "E_ADAPTER", message: error instanceof Error ? error.message : String(error) };
    }
    const endpoint = await waitForEndpoint(processHandle, requestedPort, options.endpointTimeoutMs ?? 10_000);
    if (endpoint === undefined) {
      const message = processHandle.hasExited
        ? `adapter exited before reporting an endpoint: ${processHandle.stderrTail.trim().slice(0, 300)}`
        : "adapter did not report a DAP endpoint";
      lastError = message;
      void processHandle.signalGroup("SIGTERM");
      continue;
    }
    let socket;
    try {
      socket = await connectLoopback(endpoint.port, options.socketReadyTimeoutMs ?? 5_000, endpoint.host);
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      void processHandle.signalGroup("SIGTERM");
      continue;
    }
    const close = (): void => {
      socket.end();
      socket.destroy();
    };
    const client = new DapClient(streamsTransport(socket, socket, close));
    return {
      ok: true,
      connection: { client, process: processHandle, endpoint, descriptor },
    };
  }
  return { ok: false, code: "E_ADAPTER", message: lastError };
}

function stripListenArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (arg.startsWith("--listen=")) continue;
    if (arg === "--listen") {
      index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

async function pickFreePort(): Promise<number> {
  const listener = await createLoopbackListener(0);
  const port = listener.port;
  await listener.close();
  return port;
}

async function waitForEndpoint(
  processHandle: ManagedProcess,
  requestedPort: number,
  timeoutMs: number,
): Promise<{ host: string; port: number } | undefined> {
  const { promise, resolve } = Promise.withResolvers<{ host: string; port: number } | undefined>();
  let text = "";
  const onData = (chunk: Buffer): void => {
    text = (text + chunk.toString("utf8")).slice(-4096);
    const parsed = parseLoopbackEndpoint(text);
    if (parsed !== undefined) {
      cleanup();
      resolve(parsed);
    }
  };
  const exit = setInterval(() => {
    if (processHandle.hasExited) {
      const parsed = parseLoopbackEndpoint(text);
      cleanup();
      resolve(parsed);
    }
  }, 25);
  exit.unref?.();
  const timer = setTimeout(() => {
    const parsed = parseLoopbackEndpoint(text);
    cleanup();
    resolve(parsed ?? (requestedPort !== 0 ? { host: "127.0.0.1", port: requestedPort } : undefined));
  }, timeoutMs);
  timer.unref?.();
  const cleanup = (): void => {
    clearTimeout(timer);
    clearInterval(exit);
    processHandle.child.stdout?.off("data", onData);
    processHandle.child.stderr?.off("data", onData);
  };
  processHandle.child.stdout?.on("data", onData);
  processHandle.child.stderr?.on("data", onData);
  processHandle.child.once("exit", () => {
    // 退出后交给轮询/超时给出结论，避免丢失已缓存的 endpoint。
  });
  return promise;
}
