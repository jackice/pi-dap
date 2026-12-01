import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const capturePath = process.env.PI_DAP_HTTP_CAPTURE;
const port = Number(process.env.PI_DAP_HTTP_PORT ?? "0");

function sse(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function chunk(delta, finish = null) {
  return {
    id: "chatcmpl-fake",
    object: "chat.completion.chunk",
    created: 1,
    model: "fake-1",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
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
    const tools = Array.isArray(parsed.tools) ? parsed.tools.map((tool) => tool.function?.name) : [];
    const hasToolResult = messages.some((message) => message.role === "tool");
    const wantsDebug = tools.includes("debug");
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    if (!hasToolResult && wantsDebug) {
      sse(response, chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_debug", type: "function", function: { name: "debug", arguments: JSON.stringify({ action: "status" }) } }] }));
      sse(response, chunk({}, "tool_calls"));
      response.write("data: [DONE]\n\n");
      response.end();
      return;
    }
    sse(response, chunk({ role: "assistant", content: wantsDebug && hasToolResult ? "done" : "no-debug" }));
    sse(response, chunk({}, "stop"));
    response.write("data: [DONE]\n\n");
    response.end();
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address !== null && typeof address === "object") process.stdout.write(`READY ${address.port}\n`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
