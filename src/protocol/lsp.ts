import type { Readable, Writable } from "node:stream";

const MAX_HEADER_BYTES = 8 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_BUFFER_BYTES = MAX_HEADER_BYTES + MAX_FRAME_BYTES;
const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "ascii");
const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const HEADER_DIGITS = /^\d+$/;

interface ParsedLspHeader {
  length: number;
  consumed: number;
}

function parseLspHeader(buffer: Buffer): ParsedLspHeader | "incomplete" {
  const end = buffer.indexOf(HEADER_TERMINATOR);
  if (end === -1) {
    if (buffer.length > MAX_HEADER_BYTES) throw new Error("LSP header exceeds limit");
    return "incomplete";
  }
  if (end > MAX_HEADER_BYTES) throw new Error("LSP header exceeds limit");
  const text = buffer.subarray(0, end).toString("ascii");
  let length: number | undefined;
  for (const line of text.split("\r\n")) {
    if (line.length === 0) continue;
    const separator = line.indexOf(":");
    if (separator <= 0) throw new Error("LSP invalid header line");
    const name = line.slice(0, separator);
    if (!HEADER_NAME.test(name)) throw new Error("LSP invalid header line");
    const rawValue = line.slice(separator + 1).trim();
    if (name.toLowerCase() === "content-length") {
      if (!HEADER_DIGITS.test(rawValue)) throw new Error("LSP invalid Content-Length");
      if (length !== undefined) throw new Error("LSP duplicate Content-Length");
      const value = Number(rawValue);
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("LSP invalid Content-Length");
      if (value > MAX_FRAME_BYTES) throw new Error("LSP frame exceeds limit");
      length = value;
    }
  }
  if (length === undefined) throw new Error("LSP header missing Content-Length");
  return { length, consumed: end + HEADER_TERMINATOR.length };
}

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

function isLspMessage(value: unknown): value is LspMessage {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.jsonrpc !== "2.0") return false;
  if (
    record.id !== undefined &&
    typeof record.id !== "string" &&
    (typeof record.id !== "number" || !Number.isFinite(record.id))
  ) {
    return false;
  }
  if (record.method !== undefined && (typeof record.method !== "string" || record.method.length === 0)) return false;
  if (record.error !== undefined) {
    if (typeof record.error !== "object" || record.error === null || Array.isArray(record.error)) return false;
    const error = record.error as Record<string, unknown>;
    if (typeof error.code !== "number" || !Number.isFinite(error.code) || typeof error.message !== "string") return false;
  }
  if (record.method === undefined) {
    if (record.id === undefined) return false;
    const hasResult = "result" in record;
    const hasError = record.error !== undefined;
    if (hasResult === hasError) return false;
  }
  return true;
}

/** 最小 LSP JSON-RPC 客户端：Content-Length framing、请求/通知/服务端请求。 */
export class LspClient {
  private readonly input: Readable;
  private readonly output: Writable;
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private readonly notificationHandlers = new Map<string, Set<(params: unknown) => void>>();
  private readonly timeoutMs: number;
  private closed = false;
  private readonly onData = (chunk: Buffer | string): void => {
    this.handleData(chunk);
  };
  private readonly onInputError = (error: Error): void => {
    this.fail(error);
  };
  private readonly onInputEnd = (): void => {
    this.fail(new Error("LSP transport ended"));
  };
  private readonly onInputClose = (): void => {
    this.fail(new Error("LSP transport closed"));
  };
  private readonly onOutputError = (error: Error): void => {
    this.fail(error);
  };

  constructor(input: Readable, output: Writable, options: LspClientOptions = {}) {
    this.input = input;
    this.output = output;
    this.timeoutMs = options.defaultTimeoutMs ?? 10_000;
    input.on("data", this.onData);
    input.on("error", this.onInputError);
    input.on("end", this.onInputEnd);
    input.on("close", this.onInputClose);
    output.on("error", this.onOutputError);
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
    try {
      this.send({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    try {
      this.send({ jsonrpc: "2.0", method, params });
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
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
    if (this.closed) throw new Error("LSP client closed");
    const body = Buffer.from(JSON.stringify(message), "utf8");
    this.output.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
  }

  private handleData(chunk: Buffer | string): void {
    if (this.closed) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    for (;;) {
      if (this.closed) return;
      let header: ParsedLspHeader | "incomplete";
      try {
        header = parseLspHeader(this.buffer);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      if (header === "incomplete") {
        if (this.buffer.length > MAX_BUFFER_BYTES) this.fail(new Error("LSP buffer exceeds limit"));
        return;
      }
      const frameEnd = header.consumed + header.length;
      if (this.buffer.length < frameEnd) {
        if (this.buffer.length > MAX_BUFFER_BYTES) this.fail(new Error("LSP buffer exceeds limit"));
        return;
      }
      const body = this.buffer.subarray(header.consumed, frameEnd).toString("utf8");
      this.buffer = this.buffer.subarray(frameEnd);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        this.fail(new Error("LSP invalid JSON"));
        return;
      }
      if (!isLspMessage(parsed)) {
        this.fail(new Error("invalid LSP JSON-RPC message"));
        return;
      }
      try {
        this.dispatch(parsed);
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  private dispatch(message: LspMessage): void {
    if (message.id !== undefined && message.method === undefined) {
      if (typeof message.id !== "number") return;
      const id = message.id;
      const entry = this.pending.get(id);
      if (entry === undefined) return;
      this.pending.delete(id);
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

  private detach(): void {
    this.input.off("data", this.onData);
    this.input.off("error", this.onInputError);
    this.input.off("end", this.onInputEnd);
    this.input.off("close", this.onInputClose);
    this.output.off("error", this.onOutputError);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.buffer = Buffer.alloc(0);
    this.detach();
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.notificationHandlers.clear();
  }
}
