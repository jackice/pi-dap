import type { Readable, Writable } from "node:stream";
import {
  FrameProtocolError,
  FrameReader,
  FrameWriter,
  type DapEventFrame,
  type DapRequestFrame,
  type DapResponseFrame,
  type FrameLimits,
} from "./framing.js";

export type ProtocolErrorCode =
  | "E_TIMEOUT"
  | "E_CANCELLED"
  | "E_SERVER"
  | "E_DISPOSED"
  | "E_PROTOCOL"
  | "E_BUSY";

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  readonly retryable: boolean;

  constructor(code: ProtocolErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface DapTransport {
  readable: Readable;
  writable: Writable;
  close(): void;
}

export interface DapClientOptions {
  frameLimits?: Partial<FrameLimits>;
  defaultTimeoutMs?: number;
  maxPending?: number;
  maxReverseConcurrent?: number;
}

interface Pending {
  command: string;
  resolve: (body: unknown) => void;
  reject: (error: ProtocolError) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

type EventListener = (event: DapEventFrame) => void;
type CloseListener = (error: ProtocolError | undefined) => void;
type ReverseHandler = (request: DapRequestFrame) => unknown | Promise<unknown>;

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PENDING = 32;
const DEFAULT_MAX_REVERSE = 4;

export interface RequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** DAP 客户端：单调 seq、请求/响应关联、反向请求与事件路由；不持有业务状态。 */
export class DapClient {
  private readonly reader: FrameReader;
  private readonly writer: FrameWriter;
  private readonly transport: DapTransport;
  private readonly options: Required<Pick<DapClientOptions, "defaultTimeoutMs" | "maxPending" | "maxReverseConcurrent">>;
  private readonly pending = new Map<number, Pending>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly closeListeners = new Set<CloseListener>();
  private readonly reverseHandlers = new Map<string, ReverseHandler>();
  private seq = 0;
  private reverseInFlight = 0;
  private closed = false;
  private closeError: ProtocolError | undefined;

  constructor(transport: DapTransport, options: DapClientOptions = {}) {
    this.transport = transport;
    this.options = {
      defaultTimeoutMs: options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxPending: options.maxPending ?? DEFAULT_MAX_PENDING,
      maxReverseConcurrent: options.maxReverseConcurrent ?? DEFAULT_MAX_REVERSE,
    };
    this.reader = new FrameReader(transport.readable, options.frameLimits ?? {});
    this.writer = new FrameWriter(transport.writable, options.frameLimits ?? {});
    this.reader.on("frame", (frame) => this.handleFrame(frame));
    this.reader.on("close", () => this.fail(new ProtocolError("E_DISPOSED", "transport closed")));
    this.reader.on("error", (error: Error) => this.fail(new ProtocolError("E_PROTOCOL", error.message)));
    this.reader.on("protocolError", (error: FrameProtocolError) => this.fail(new ProtocolError("E_PROTOCOL", error.message)));
    this.writer.on("error", (error) => this.fail(new ProtocolError("E_PROTOCOL", `write failed: ${error.message}`)));
    this.reader.listen();
  }

  get pendingCount(): number {
    return this.pending.size;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onEvent(listener: EventListener): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  onClose(listener: CloseListener): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }

  registerReverseHandler(command: string, handler: ReverseHandler): void {
    this.reverseHandlers.set(command, handler);
  }

  async request<T = unknown>(command: string, args?: unknown, options: RequestOptions = {}): Promise<T> {
    if (this.closed) throw this.closeError ?? new ProtocolError("E_DISPOSED", "client disposed");
    if (this.pending.size >= this.options.maxPending) {
      throw new ProtocolError("E_BUSY", `too many pending DAP requests (${this.pending.size})`);
    }
    const timeoutMs = options.timeoutMs ?? this.options.defaultTimeoutMs;
    const seq = ++this.seq;
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();

    const onAbort = (): void => {
      this.settle(seq, new ProtocolError("E_CANCELLED", `request cancelled: ${command}`));
    };
    if (options.signal?.aborted === true) throw new ProtocolError("E_CANCELLED", `request cancelled: ${command}`);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      this.settle(seq, new ProtocolError("E_TIMEOUT", `request timed out: ${command}`, true));
    }, Math.max(1, timeoutMs));
    timer.unref?.();

    this.pending.set(seq, {
      command,
      resolve: (body) => resolve(body),
      reject,
      timer,
      cleanup: () => options.signal?.removeEventListener("abort", onAbort),
    });

    const frame: DapRequestFrame = { seq, type: "request", command, ...(args === undefined ? {} : { arguments: args }) };
    try {
      await this.writer.write(frame);
    } catch (error) {
      this.settle(seq, error instanceof ProtocolError ? error : new ProtocolError("E_PROTOCOL", String(error)));
    }
    return (await promise) as T;
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = new ProtocolError("E_DISPOSED", "client disposed");
    for (const [seq, pending] of this.pending) {
      pending.cleanup();
      clearTimeout(pending.timer);
      pending.reject(this.closeError);
      this.pending.delete(seq);
    }
    this.reader.dispose();
    try {
      this.writer.end();
    } catch {
      // 传输已损坏时关闭失败不影响清理。
    }
    try {
      this.transport.close();
    } catch {
      // 同上。
    }
    for (const listener of this.closeListeners) listener(this.closeError);
    this.eventListeners.clear();
    this.closeListeners.clear();
  }

  private settle(seq: number, error?: ProtocolError, body?: unknown): void {
    const pending = this.pending.get(seq);
    if (pending === undefined) return;
    this.pending.delete(seq);
    clearTimeout(pending.timer);
    pending.cleanup();
    if (error !== undefined) pending.reject(error);
    else pending.resolve(body);
  }

  private handleFrame(frame: DapEventFrame | DapResponseFrame | DapRequestFrame): void {
    if (this.closed) return;
    if (frame.type === "response") {
      this.handleResponse(frame);
      return;
    }
    if (frame.type === "event") {
      for (const listener of this.eventListeners) {
        try {
          listener(frame);
        } catch {
          // 事件监听错误不能影响协议读取。
        }
      }
      return;
    }
    void this.handleReverse(frame);
  }

  private handleResponse(frame: DapResponseFrame): void {
    const pending = this.pending.get(frame.request_seq);
    if (pending === undefined) return;
    if (pending.command !== frame.command) {
      this.settle(frame.request_seq, new ProtocolError("E_PROTOCOL", `response command mismatch: ${frame.command}`));
      return;
    }
    if (!frame.success) {
      const message = typeof frame.message === "string" && frame.message.length > 0 ? frame.message : "adapter rejected request";
      this.settle(frame.request_seq, new ProtocolError("E_SERVER", `${frame.command} failed: ${message}`));
      return;
    }
    this.settle(frame.request_seq, undefined, frame.body);
  }

  private async handleReverse(request: DapRequestFrame): Promise<void> {
    const handler = this.reverseHandlers.get(request.command);
    const respond = async (success: boolean, body?: unknown, message?: string): Promise<void> => {
      const frame: DapResponseFrame = {
        seq: ++this.seq,
        type: "response",
        request_seq: request.seq,
        success,
        command: request.command,
        ...(message === undefined ? {} : { message }),
        ...(body === undefined ? {} : { body }),
      };
      try {
        await this.writer.write(frame);
      } catch {
        // Adapter 已断开时反向响应无法送达，交给关闭流程处理。
      }
    };
    if (handler === undefined) {
      await respond(false, undefined, `unsupported reverse request: ${request.command}`);
      return;
    }
    if (this.reverseInFlight >= this.options.maxReverseConcurrent) {
      await respond(false, undefined, "too many concurrent reverse requests");
      return;
    }
    this.reverseInFlight += 1;
    try {
      const body = await handler(request);
      await respond(true, body);
    } catch (error) {
      await respond(false, undefined, error instanceof Error ? error.message : String(error));
    } finally {
      this.reverseInFlight -= 1;
    }
  }

  private fail(error: ProtocolError): void {
    if (this.closed) return;
    this.closeError = error;
    this.closed = true;
    for (const [seq, pending] of this.pending) {
      pending.cleanup();
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(seq);
    }
    this.reader.dispose();
    for (const listener of this.closeListeners) listener(error);
    this.eventListeners.clear();
    this.closeListeners.clear();
  }
}

/** 单请求的最小 transport：用于 e2e 断言和测试。 */
export function streamsTransport(readable: Readable, writable: Writable, close: () => void = () => undefined): DapTransport {
  return { readable, writable, close };
}
