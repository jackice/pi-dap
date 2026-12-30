import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { DapEventFrame, DapResponseFrame } from "../../src/protocol/framing.js";
import { FrameProtocolError, FrameReader, encodeFrame } from "../../src/protocol/framing.js";
import { DapClient, ProtocolError, streamsTransport } from "../../src/protocol/client.js";

function split(buffer: Buffer, parts: number): Buffer[] {
  const size = Math.ceil(buffer.length / parts);
  const result: Buffer[] = [];
  for (let offset = 0; offset < buffer.length; offset += size) result.push(buffer.subarray(offset, offset + size));
  return result;
}

function frame(seq: number, type: string, body: Record<string, unknown>): Buffer {
  return encodeFrame({ seq, type, ...body });
}

describe("FrameReader", () => {
  it("parses fragmented, coalesced and non-ASCII frames", async () => {
    const stream = new PassThrough();
    const reader = new FrameReader(stream);
    const frames: unknown[] = [];
    reader.on("frame", (value) => frames.push(value));
    reader.listen();

    const first = frame(1, "event", { event: "output", body: { output: "中文 ✓\n" } });
    const second = frame(2, "event", { event: "stopped", body: { reason: "breakpoint" } });
    for (const part of split(Buffer.concat([first, second]), 7)) stream.write(part);
    await new Promise((resolve) => setImmediate(resolve));

    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ event: "output", body: { output: "中文 ✓\n" } });
    expect(frames[1]).toMatchObject({ event: "stopped" });
    reader.dispose();
  });

  it("fails fast on duplicate Content-Length and oversized frames", () => {
    const reader = new FrameReader(new PassThrough(), { maxFrameBytes: 16 });
    const errors: unknown[] = [];
    reader.on("error", (error) => errors.push(error));
    const stream = new PassThrough();
    const small = new FrameReader(stream, { maxFrameBytes: 16 });
    small.on("error", (error) => errors.push(error));
    small.listen();
    stream.write("Content-Length: 4\r\nContent-Length: 4\r\n\r\n{}");
    expect(errors[0]).toBeInstanceOf(FrameProtocolError);
    expect(String(read<Error>(errors[0]).message)).toContain("duplicate");

    const huge = new PassThrough();
    const hugeReader = new FrameReader(huge, { maxFrameBytes: 16 });
    const hugeErrors: unknown[] = [];
    hugeReader.on("error", (error) => hugeErrors.push(error));
    hugeReader.listen();
    huge.write("Content-Length: 1024\r\n\r\n");
    expect(hugeErrors[0]).toBeInstanceOf(FrameProtocolError);
    reader.dispose();
    small.dispose();
    hugeReader.dispose();
  });

  it("removes all stream listeners on dispose, close and error", () => {
    const events = ["data", "end", "close", "error"] as const;
    for (const outcome of ["dispose", "end", "error"] as const) {
      const stream = new PassThrough();
      const reader = new FrameReader(stream);
      reader.on("error", () => undefined);
      reader.listen();
      for (const event of events) expect(stream.listenerCount(event)).toBe(1);
      if (outcome === "dispose") reader.dispose();
      else if (outcome === "end") stream.emit("end");
      else stream.emit("error", new Error("boom"));
      for (const event of events) expect(stream.listenerCount(event), `${outcome}:${event}`).toBe(0);
    }
  });
});

interface Harness {
  client: DapClient;
  toClient: PassThrough;
  toAdapter: PassThrough;
  written: unknown[];
  closeCount: { value: number };
}

function harness(options: ConstructorParameters<typeof DapClient>[1] = {}): Harness {
  const toClient = new PassThrough();
  const toAdapter = new PassThrough();
  const written: unknown[] = [];
  const closeCount = { value: 0 };
  toAdapter.on("data", (chunk: Buffer) => {
    let rest = chunk;
    while (rest.length > 0) {
      const end = rest.indexOf("\r\n\r\n", 0, "ascii");
      if (end === -1) break;
      const header = rest.subarray(0, end).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (match === null) break;
      const length = Number(match[1]);
      const start = end + 4;
      if (rest.length < start + length) break;
      written.push(JSON.parse(rest.subarray(start, start + length).toString("utf8")));
      rest = rest.subarray(start + length);
    }
  });
  const client = new DapClient(
    streamsTransport(toClient, toAdapter, () => {
      closeCount.value += 1;
    }),
    options,
  );
  return { client, toClient, toAdapter, written, closeCount };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("DapClient", () => {
  it("matches responses by request_seq and verifies command", async () => {
    const h = harness();
    const request = h.client.request<{ threadId: number }>("threads");
    await tick();
    const sent = read<{ seq: number; command: string }>(h.written[0]);
    expect(sent.command).toBe("threads");
    const response: DapResponseFrame = {
      seq: 1,
      type: "response",
      request_seq: sent.seq,
      success: true,
      command: "threads",
      body: { threads: [{ id: 1, name: "main" }] },
    };
    h.toClient.write(encodeFrame(response));
    await expect(request).resolves.toEqual({ threads: [{ id: 1, name: "main" }] });
    h.client.dispose();
  });

  it("rejects on command mismatch, adapter failure and timeout", async () => {
    const h = harness({ defaultTimeoutMs: 50 });
    const mismatch = h.client.request("threads");
    await tick();
    const first = read<{ seq: number }>(h.written[0]);
    h.toClient.write(
      encodeFrame({ seq: 2, type: "response", request_seq: first.seq, success: true, command: "stackTrace", body: {} }),
    );
    await expect(mismatch).rejects.toMatchObject({ code: "E_PROTOCOL" });

    const failure = h.client.request("continue");
    await tick();
    const second = read<{ seq: number }>(h.written[1]);
    h.toClient.write(
      encodeFrame({
        seq: 3,
        type: "response",
        request_seq: second.seq,
        success: false,
        command: "continue",
        message: "no stopped thread",
      }),
    );
    await expect(failure).rejects.toMatchObject({ code: "E_SERVER", message: expect.stringContaining("no stopped thread") });

    await expect(h.client.request("pause")).rejects.toMatchObject({ code: "E_TIMEOUT" });
    h.client.dispose();
  });

  it("ignores late responses and clears pending on dispose", async () => {
    const h = harness({ defaultTimeoutMs: 30 });
    const request = h.client.request("pause");
    await tick();
    const sent = read<{ seq: number }>(h.written[0]);
    await expect(request).rejects.toMatchObject({ code: "E_TIMEOUT" });
    h.toClient.write(
      encodeFrame({ seq: 2, type: "response", request_seq: sent.seq, success: true, command: "pause", body: {} }),
    );
    await tick();
    expect(h.client.pendingCount).toBe(0);

    const second = h.client.request("pause");
    await tick();
    h.client.dispose();
    await expect(second).rejects.toMatchObject({ code: "E_DISPOSED" });
  });

  it("routes events and answers reverse requests", async () => {
    const h = harness();
    const events: DapEventFrame[] = [];
    h.client.onEvent((event) => events.push(event));
    h.client.registerReverseHandler("runInTerminal", (request) => {
      expect(request.arguments).toMatchObject({ cwd: "/tmp" });
      return { processId: 99 };
    });
    h.toClient.write(encodeFrame({ seq: 1, type: "event", event: "stopped", body: { reason: "breakpoint" } }));
    h.toClient.write(
      encodeFrame({ seq: 2, type: "request", command: "runInTerminal", arguments: { cwd: "/tmp", args: ["echo"] } }),
    );
    await tick();
    expect(events[0]).toMatchObject({ event: "stopped" });
    expect(h.written[0]).toMatchObject({ type: "response", request_seq: 2, success: true, body: { processId: 99 } });

    h.toClient.write(encodeFrame({ seq: 3, type: "request", command: "startDebugging", arguments: {} }));
    await tick();
    expect(h.written[1]).toMatchObject({ type: "response", request_seq: 3, success: false });
    expect(String(read<{ message: string }>(h.written[1]).message)).toContain("unsupported");
    h.client.dispose();
  });

  it("bounds pending requests and rejects after abort", async () => {
    const h = harness({ maxPending: 1, defaultTimeoutMs: 1_000 });
    const first = h.client.request("threads");
    await tick();
    await expect(h.client.request("stackTrace")).rejects.toMatchObject({ code: "E_BUSY" });

    const abortable = harness({ defaultTimeoutMs: 1_000 });
    const controller = new AbortController();
    const second = abortable.client.request("pause", undefined, { signal: controller.signal });
    controller.abort();
    await expect(second).rejects.toMatchObject({ code: "E_CANCELLED" });
    abortable.client.dispose();

    h.client.dispose();
    await expect(first).rejects.toBeInstanceOf(ProtocolError);
  });

  it("closes on malformed frames", async () => {
    const h = harness();
    const errors: unknown[] = [];
    h.client.onClose((error) => errors.push(error));
    h.toClient.write("Content-Length: 5\r\n\r\n{oops");
    await tick();
    expect(h.client.isClosed).toBe(true);
    expect(String(read<Error>(errors[0]).message)).toContain("invalid JSON");
  });

  it("closes the underlying transport once on protocol failure and preserves the error", async () => {
    const h = harness();
    const errors: unknown[] = [];
    h.client.onClose((error) => errors.push(error));
    h.toClient.write("Content-Length: 5\r\n\r\n{oops");
    await tick();
    expect(h.client.isClosed).toBe(true);
    expect(h.closeCount.value).toBe(1);
    expect(errors[0]).toMatchObject({ code: "E_PROTOCOL" });
    h.client.dispose();
    expect(h.closeCount.value).toBe(1);
  });

  it("times out and cancels blocked writes without unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const blocked = new Writable({
      write(_chunk, _encoding, _callback) {
        // 模拟不读取数据的适配器：写入回调永不返回。
      },
    });
    const client = new DapClient(streamsTransport(new PassThrough(), blocked, () => blocked.destroy()));
    try {
      await expect(client.request("threads", undefined, { timeoutMs: 30 })).rejects.toMatchObject({ code: "E_TIMEOUT" });
      const controller = new AbortController();
      const pending = client.request("threads", undefined, { timeoutMs: 5_000, signal: controller.signal });
      setTimeout(() => controller.abort(), 10);
      await expect(pending).rejects.toMatchObject({ code: "E_CANCELLED" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);
      expect(client.pendingCount).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      client.dispose();
      blocked.destroy();
    }
  }, 2_000);
});

function read<T>(value: unknown): T {
  if (typeof value !== "object" || value === null) throw new Error("expected object");
  return value as T;
}
