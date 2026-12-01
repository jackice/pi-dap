import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const capturePath = process.env.PI_DAP_HTTP_CAPTURE;
const port = Number(process.env.PI_DAP_HTTP_PORT ?? "0");

function event(response, name, payload) {
  response.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
}

const server = createServer((request, response) => {
  let body = "";
  request.on("data", (part) => {
    body += part.toString("utf8");
  });
  request.on("end", () => {
    let parsed;
    try {
      parsed = JSON.parse(body);
    } catch {
      response.writeHead(400).end();
      return;
    }
    if (capturePath !== undefined) appendFileSync(capturePath, `${body}\n`);
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    const tools = Array.isArray(parsed.tools) ? parsed.tools.map((tool) => tool.name) : [];
    const hasToolResult = messages.some(
      (message) => Array.isArray(message.content) && message.content.some((part) => part.type === "tool_result"),
    );
    const wantsDebug = tools.includes("debug");
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    event(response, "message_start", {
      type: "message_start",
      message: {
        id: "msg_fake",
        type: "message",
        role: "assistant",
        content: [],
        model: "fake-1",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    });
    if (!hasToolResult && wantsDebug) {
      event(response, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_fake", name: "debug", input: {} },
      });
      event(response, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify({ action: "status" }) },
      });
      event(response, "content_block_stop", { type: "content_block_stop", index: 0 });
      event(response, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 5 },
      });
    } else {
      const text = wantsDebug && hasToolResult ? "done" : "no-debug";
      event(response, "content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      event(response, "content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text },
      });
      event(response, "content_block_stop", { type: "content_block_stop", index: 0 });
      event(response, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 2 },
      });
    }
    event(response, "message_stop", { type: "message_stop" });
    response.end();
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address !== null && typeof address === "object") process.stdout.write(`READY ${address.port}\n`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
