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
