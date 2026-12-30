import { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

export type DapFrameKind = "request" | "response" | "event";

export interface DapFrameBase {
  seq: number;
  type: DapFrameKind;
}

export interface DapRequestFrame extends DapFrameBase {
  type: "request";
  command: string;
  arguments?: unknown;
}

export interface DapResponseFrame extends DapFrameBase {
  type: "response";
  request_seq: number;
  success: boolean;
  command: string;
  message?: string;
  body?: unknown;
  error?: unknown;
}

export interface DapEventFrame extends DapFrameBase {
  type: "event";
  event: string;
  body?: unknown;
}

export type DapFrame = DapRequestFrame | DapResponseFrame | DapEventFrame;

export interface FrameLimits {
  maxHeaderBytes: number;
  maxFrameBytes: number;
  maxQueuedBytes: number;
  maxMessagesPerWindow: number;
  windowMs: number;
}

export const DEFAULT_FRAME_LIMITS: FrameLimits = {
  maxHeaderBytes: 8 * 1024,
  maxFrameBytes: 8 * 1024 * 1024,
  maxQueuedBytes: 16 * 1024 * 1024,
  maxMessagesPerWindow: 2000,
  windowMs: 10_000,
};

export class FrameProtocolError extends Error {
  readonly code = "E_PROTOCOL";

  constructor(message: string) {
    super(message);
    this.name = "FrameProtocolError";
  }
}

const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "ascii");
const CONTENT_LENGTH = /^Content-Length:\s*(\d+)\s*$/i;

interface ParsedHeader {
  length: number;
  consumed: number;
}

function parseHeader(buffer: Buffer, limits: FrameLimits): ParsedHeader | "incomplete" {
  const end = buffer.indexOf(HEADER_TERMINATOR);
  if (end === -1) {
    if (buffer.length > limits.maxHeaderBytes) throw new FrameProtocolError("header exceeds limit");
    return "incomplete";
  }
  if (end > limits.maxHeaderBytes) throw new FrameProtocolError("header exceeds limit");
  const text = buffer.subarray(0, end).toString("ascii");
  let length: number | undefined;
  for (const line of text.split("\r\n")) {
    if (line.length === 0) continue;
    const match = CONTENT_LENGTH.exec(line);
    if (match === null) {
      // 其他 header 允许但忽略；非 ASCII header 由 ascii 解码成替换字符后仍不匹配。
      if (!/^[A-Za-z0-9-]+:\s*[^\r\n]*$/.test(line)) throw new FrameProtocolError("invalid header line");
      continue;
    }
    if (length !== undefined) throw new FrameProtocolError("duplicate Content-Length");
    length = Number(match[1]);
  }
  if (length === undefined) throw new FrameProtocolError("missing Content-Length");
  if (!Number.isSafeInteger(length) || length < 0) throw new FrameProtocolError("invalid Content-Length");
  if (length > limits.maxFrameBytes) throw new FrameProtocolError("frame exceeds limit");
  return { length, consumed: end + HEADER_TERMINATOR.length };
}

function parseFrame(body: Buffer): DapFrame {
  let value: unknown;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    throw new FrameProtocolError("invalid JSON body");
  }
  if (typeof value !== "object" || value === null) throw new FrameProtocolError("frame is not an object");
  const record = value as Record<string, unknown>;
  if (typeof record.seq !== "number" || !Number.isInteger(record.seq) || record.seq < 0) {
    throw new FrameProtocolError("invalid seq");
  }
  const type = record.type;
  if (type === "response") {
    if (typeof record.request_seq !== "number" || typeof record.success !== "boolean" || typeof record.command !== "string") {
      throw new FrameProtocolError("invalid response frame");
    }
  } else if (type === "event") {
    if (typeof record.event !== "string") throw new FrameProtocolError("invalid event frame");
  } else if (type === "request") {
    if (typeof record.command !== "string") throw new FrameProtocolError("invalid request frame");
  } else {
    throw new FrameProtocolError("unknown frame type");
  }
  return value as DapFrame;
}

/** DAP Content-Length framing reader：处理拆包、粘包、多帧与 UTF-8 body。 */
export class FrameReader extends EventEmitter {
  private readonly stream: Readable;
  private readonly limits: FrameLimits;
  private buffer: Buffer = Buffer.alloc(0);
  private listening = false;
  private failed = false;
  private readonly messageTimes: number[] = [];
  private readonly onData = (chunk: Buffer | string): void => {
    if (this.failed) return;
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.buffer = this.buffer.length === 0 ? bytes : Buffer.concat([this.buffer, bytes]);
    this.drain();
  };
  private readonly onEnd = (): void => this.emitClose();
  private readonly onClose = (): void => this.emitClose();
  private readonly onError = (error: Error): void => this.fail(new FrameProtocolError(error.message));

  constructor(stream: Readable, limits: Partial<FrameLimits> = {}) {
    super();
    this.stream = stream;
    this.limits = { ...DEFAULT_FRAME_LIMITS, ...limits };
  }

  listen(): void {
    if (this.listening) throw new Error("reader already listening");
    this.listening = true;
    this.stream.on("data", this.onData);
    this.stream.on("end", this.onEnd);
    this.stream.on("close", this.onClose);
    this.stream.on("error", this.onError);
    this.drain();
  }

  dispose(): void {
    this.failed = true;
    this.detach();
    this.buffer = Buffer.alloc(0);
    this.removeAllListeners();
  }

  private detach(): void {
    this.stream.off("data", this.onData);
    this.stream.off("end", this.onEnd);
    this.stream.off("close", this.onClose);
    this.stream.off("error", this.onError);
  }

  private drain(): void {
    while (!this.failed) {
      let header: ParsedHeader | "incomplete";
      try {
        header = parseHeader(this.buffer, this.limits);
      } catch (error) {
        this.fail(error);
        return;
      }
      if (header === "incomplete") {
        if (this.buffer.length > this.limits.maxQueuedBytes) this.fail(new FrameProtocolError("queued bytes exceed limit"));
        return;
      }
      const frameEnd = header.consumed + header.length;
      if (this.buffer.length < frameEnd) {
        if (this.buffer.length > this.limits.maxQueuedBytes) this.fail(new FrameProtocolError("queued bytes exceed limit"));
        return;
      }
      const body = this.buffer.subarray(header.consumed, frameEnd);
      this.buffer = this.buffer.subarray(frameEnd);
      if (!this.admitMessage()) return;
      let frame: DapFrame;
      try {
        frame = parseFrame(body);
      } catch (error) {
        this.fail(error);
        return;
      }
      this.emit("frame", frame);
    }
  }

  private admitMessage(): boolean {
    const now = Date.now();
    const windowStart = now - this.limits.windowMs;
    while (this.messageTimes.length > 0 && this.messageTimes[0]! < windowStart) this.messageTimes.shift();
    if (this.messageTimes.length >= this.limits.maxMessagesPerWindow) {
      this.fail(new FrameProtocolError("message rate exceeds limit"));
      return false;
    }
    this.messageTimes.push(now);
    return true;
  }

  private fail(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.detach();
    const failure = error instanceof Error ? error : new FrameProtocolError(String(error));
    this.emit("error", failure);
    if (failure instanceof FrameProtocolError) this.emit("protocolError", failure);
  }

  private emitClose(): void {
    if (this.failed) return;
    this.failed = true;
    this.detach();
    this.emit("close");
  }
}

export class FrameWriter {
  private readonly stream: Writable;
  private readonly maxFrameBytes: number;
  private readonly maxQueuedBytes: number;
  private closed = false;

  constructor(stream: Writable, limits: Partial<Pick<FrameLimits, "maxFrameBytes" | "maxQueuedBytes">> = {}) {
    this.stream = stream;
    this.maxFrameBytes = limits.maxFrameBytes ?? DEFAULT_FRAME_LIMITS.maxFrameBytes;
    this.maxQueuedBytes = limits.maxQueuedBytes ?? DEFAULT_FRAME_LIMITS.maxQueuedBytes;
    stream.on("error", (error: Error) => {
      this.closed = true;
      this.emitter.emit("error", error);
    });
  }

  private readonly emitter = new EventEmitter();

  on(event: "error", listener: (error: Error) => void): () => void {
    this.emitter.on(event, listener);
    return () => this.emitter.off(event, listener);
  }

  async write(frame: unknown): Promise<void> {
    if (this.closed) throw new FrameProtocolError("writer closed");
    const body = Buffer.from(JSON.stringify(frame), "utf8");
    if (body.length > this.maxFrameBytes) throw new FrameProtocolError("frame exceeds limit");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
    const payload = Buffer.concat([header, body]);
    if (this.stream.writableLength + payload.length > this.maxQueuedBytes) {
      throw new FrameProtocolError("queued write bytes exceed limit");
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.stream.write(payload, (error) => {
      if (error) reject(error);
      else resolve();
    });
    await promise;
  }

  /** 在 backpressure 下等待 drain，供大批量写入使用。 */
  async flush(): Promise<void> {
    if (this.closed) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.stream.write("", () => resolve());
    await promise;
  }

  end(): void {
    this.closed = true;
    this.stream.end();
  }
}

export function encodeFrame(frame: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(frame), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}
