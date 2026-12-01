import type { Readable, Writable } from "node:stream";

export interface LspMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class LspError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "LspError";
    this.code = code;
  }
}

export interface LspClientOptions {
  defaultTimeoutMs?: number;
}

/** 最小 LSP JSON-RPC 客户端：Content-Length framing、请求/通知/服务端请求。 */
export class LspClient {
  private readonly output: Writable;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly notificationHandlers = new Map<string, Set<(params: unknown) => void>>();
  private readonly timeoutMs: number;
  private closed = false;

  constructor(input: Readable, output: Writable, options: LspClientOptions = {}) {
    this.output = output;
    this.timeoutMs = options.defaultTimeoutMs ?? 10_000;
    input.on("data", (chunk: Buffer) => this.onData(chunk));
    input.on("error", (error: Error) => this.fail(error));
    input.on("close", () => this.fail(new Error("LSP transport closed")));
    output.on("error", (error: Error) => this.fail(error));
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    if (this.closed) return Promise.reject(new Error("LSP client closed"));
    const id = ++this.seq;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`LSP request timed out: ${method}`));
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
    this.send({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    this.send({ jsonrpc: "2.0", method, params });
  }

  onNotification(method: string, handler: (params: unknown) => void): () => void {
    const set = this.notificationHandlers.get(method) ?? new Set();
    set.add(handler);
    this.notificationHandlers.set(method, set);
    return () => set.delete(handler);
  }

  dispose(): void {
    this.fail(new Error("LSP client disposed"));
  }

  private send(message: LspMessage): void {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.output.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  private onData(chunk: Buffer | string): void {
    if (this.closed) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    for (;;) {
      const end = this.buffer.indexOf("\r\n\r\n");
      if (end === -1) {
        if (this.buffer.length > 8 * 1024) this.fail(new Error("LSP header exceeds limit"));
        return;
      }
      const header = this.buffer.subarray(0, end).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (match === null) {
        this.fail(new Error("LSP header missing Content-Length"));
        return;
      }
      const length = Number(match[1]);
      const start = end + 4;
      if (length > 8 * 1024 * 1024) {
        this.fail(new Error("LSP frame exceeds limit"));
        return;
      }
      if (this.buffer.length < start + length) return;
      const body = this.buffer.subarray(start, start + length).toString("utf8");
      this.buffer = this.buffer.subarray(start + length);
      let message: LspMessage;
      try {
        message = JSON.parse(body) as LspMessage;
      } catch {
        this.fail(new Error("LSP invalid JSON"));
        return;
      }
      this.dispatch(message);
    }
  }

  private dispatch(message: LspMessage): void {
    if (message.id !== undefined && message.method === undefined) {
      const entry = this.pending.get(Number(message.id));
      if (entry === undefined) return;
      this.pending.delete(Number(message.id));
      clearTimeout(entry.timer);
      if (message.error !== undefined) entry.reject(new LspError(message.error.code, message.error.message));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === undefined) return;
    if (message.id !== undefined) {
      this.answerServerRequest(message);
      return;
    }
    for (const handler of this.notificationHandlers.get(message.method) ?? []) {
      try {
        handler(message.params);
      } catch {
        // 通知处理错误不能中断读取。
      }
    }
  }

  private answerServerRequest(message: LspMessage): void {
    const id = message.id;
    if (id === undefined) return;
    let result: unknown = null;
    if (message.method === "workspace/configuration") {
      const params = message.params as { items?: unknown[] } | undefined;
      result = (params?.items ?? []).map(() => null);
    } else if (message.method === "client/registerCapability" || message.method === "client/unregisterCapability") {
      result = null;
    } else if (message.method === "window/workDoneProgress/create") {
      result = null;
    } else {
      this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `unsupported server request: ${message.method}` } });
      return;
    }
    this.send({ jsonrpc: "2.0", id, result });
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }
}
