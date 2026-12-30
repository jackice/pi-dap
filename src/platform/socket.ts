import { createServer, connect, type Server, type Socket } from "node:net";

export interface Listener {
  server: Server;
  port: number;
  close(): Promise<void>;
}

export async function createLoopbackListener(port = 0): Promise<Listener> {
  const { promise, resolve, reject } = Promise.withResolvers<Listener>();
  const server = createServer();
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => {
    const address = server.address();
    if (address === null || typeof address === "string") {
      server.close();
      reject(new Error("failed to bind loopback listener"));
      return;
    }
    resolve({
      server,
      port: address.port,
      close: async () => {
        const done = Promise.withResolvers<void>();
        server.close(() => done.resolve());
        await done.promise;
      },
    });
  });
  return promise;
}

export async function connectLoopback(
  port: number,
  timeoutMs = 5_000,
  host = "127.0.0.1",
  signal?: AbortSignal,
): Promise<Socket> {
  if (signal?.aborted === true) throw new Error("connection cancelled");
  const { promise, resolve, reject } = Promise.withResolvers<Socket>();
  const socket = connect({ host, port });
  let settled = false;
  const finish = (): void => {
    clearTimeout(timer);
    socket.off("connect", onConnect);
    socket.off("error", onError);
    signal?.removeEventListener("abort", onAbort);
  };
  const onConnect = (): void => {
    if (settled) return;
    settled = true;
    finish();
    resolve(socket);
  };
  const onError = (error: Error): void => {
    if (settled) return;
    settled = true;
    finish();
    reject(error);
  };
  const onAbort = (): void => {
    if (settled) return;
    settled = true;
    finish();
    socket.destroy();
    reject(new Error("connection cancelled"));
  };
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    finish();
    socket.destroy();
    reject(new Error(`timed out connecting to 127.0.0.1:${port}`));
  }, Math.max(1, timeoutMs));
  timer.unref?.();
  socket.once("connect", onConnect);
  socket.once("error", onError);
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

/** 从 adapter 日志中解析它实际绑定的 loopback endpoint。 */
export function parseLoopbackEndpoint(text: string): { host: string; port: number } | undefined {
  const match = /(?:127\.0\.0\.1|localhost|\[::1\]):(\d{2,5})\b/.exec(text);
  if (match === null) return undefined;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return undefined;
  const host = match[0].startsWith("[::1]") ? "::1" : "127.0.0.1";
  return { host, port };
}
