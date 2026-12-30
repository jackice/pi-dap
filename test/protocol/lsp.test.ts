import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { LspClient } from "../../src/protocol/lsp.js";

function frame(message: unknown): Buffer {
  const body = Buffer.from(typeof message === "string" ? message : JSON.stringify(message), "utf8");
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]);
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("LspClient", () => {
  it("matches responses and dispatches notifications", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new LspClient(input, output);
    const notifications: unknown[] = [];
    client.onNotification("language/status", (params) => notifications.push(params));
    const pending = client.request("initialize", {});
    input.write(frame({ jsonrpc: "2.0", id: 1, result: { capabilities: {} } }));
    await expect(pending).resolves.toEqual({ capabilities: {} });
    input.write(frame({ jsonrpc: "2.0", method: "language/status", params: { type: "ServiceReady" } }));
    expect(notifications).toEqual([{ type: "ServiceReady" }]);
    client.dispose();
  });

  it("fails invalid JSON-RPC frames without throwing from stream callbacks", async () => {
    for (const invalid of ["null", "[]", JSON.stringify({ jsonrpc: "2.0", id: null })]) {
      const input = new PassThrough();
      const output = new PassThrough();
      const client = new LspClient(input, output);
      const pending = client.request("initialize", {});
      expect(() => input.write(frame(invalid))).not.toThrow();
      await expect(pending).rejects.toThrow();
      expect(input.listenerCount("data")).toBe(0);
      client.dispose();
    }
  });

  it("rejects duplicate Content-Length headers", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new LspClient(input, output);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} });
    const pending = client.request("initialize", {});
    input.write(
      Buffer.concat([
        Buffer.from(
          `Content-Length: ${Buffer.byteLength(body)}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
          "ascii",
        ),
        Buffer.from(body, "utf8"),
      ]),
    );
    await expect(pending).rejects.toThrow("duplicate Content-Length");
    expect(input.listenerCount("data")).toBe(0);
  });

  it("rejects malformed Content-Length before a later valid header", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new LspClient(input, output);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} });
    const pending = client.request("initialize", {});
    input.write(
      Buffer.concat([
        Buffer.from(
          `Content-Length: invalid\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
          "ascii",
        ),
        Buffer.from(body, "utf8"),
      ]),
    );
    await expect(pending).rejects.toThrow("invalid Content-Length");
    expect(input.listenerCount("data")).toBe(0);
  });

  it("rejects responses that contain both result and error", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new LspClient(input, output);
    const pending = client.request("initialize", {});
    input.write(frame({ jsonrpc: "2.0", id: 1, result: null, error: { code: 1, message: "bad" } }));
    await expect(pending).rejects.toThrow("invalid LSP JSON-RPC message");
    expect(input.listenerCount("data")).toBe(0);
  });

  it("matches response ids by type instead of converting strings to numbers", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new LspClient(input, output);
    const pending = client.request("initialize", {});
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    input.write(frame({ jsonrpc: "2.0", id: "1", result: "wrong" }));
    await tick();
    await tick();
    expect(settled).toBe(false);
    input.write(frame({ jsonrpc: "2.0", id: 1, result: "right" }));
    await expect(pending).resolves.toBe("right");
    client.dispose();
  });

  it("parses coalesced large valid frames before enforcing the buffer limit", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new LspClient(input, output);
    let notifications = 0;
    client.onNotification("language/status", () => {
      notifications += 1;
    });
    const pending = client.request("initialize", {});
    const large = "x".repeat(4_500_000);
    input.write(
      Buffer.concat([
        frame({ jsonrpc: "2.0", id: 1, result: large }),
        frame({ jsonrpc: "2.0", method: "language/status", params: { text: large } }),
      ]),
    );
    await expect(pending).resolves.toBe(large);
    expect(notifications).toBe(1);
    client.dispose();
  }, 10_000);

  it("rejects pending requests on invalid field types and disconnect", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const client = new LspClient(input, output);
    const pending = client.request("initialize", {});
    input.write(frame({ jsonrpc: "2.0", id: 1, error: { code: "bad", message: 1 } }));
    await expect(pending).rejects.toThrow();
    await expect(client.request("initialize", {})).rejects.toThrow();

    const otherInput = new PassThrough();
    const otherOutput = new PassThrough();
    const other = new LspClient(otherInput, otherOutput);
    const waiting = other.request("initialize", {});
    other.dispose();
    await expect(waiting).rejects.toThrow("disposed");
  });

  it("removes stream listeners on dispose and transport errors", async () => {
    for (const outcome of ["dispose", "error"] as const) {
      const input = new PassThrough();
      const output = new PassThrough();
      const client = new LspClient(input, output);
      expect(input.listenerCount("data")).toBe(1);
      expect(input.listenerCount("error")).toBe(1);
      expect(input.listenerCount("end")).toBe(1);
      expect(input.listenerCount("close")).toBe(1);
      expect(output.listenerCount("error")).toBe(1);
      if (outcome === "dispose") client.dispose();
      else input.emit("error", new Error("boom"));
      expect(input.listenerCount("data"), outcome).toBe(0);
      expect(input.listenerCount("error"), outcome).toBe(0);
      expect(input.listenerCount("end"), outcome).toBe(0);
      expect(input.listenerCount("close"), outcome).toBe(0);
      expect(output.listenerCount("error"), outcome).toBe(0);
      await tick();
    }
  });
});
