import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const capturePath = process.env.PI_DAP_HTTP_CAPTURE;
const port = Number(process.env.PI_DAP_HTTP_PORT ?? "0");

function event(response, payload) {
  response.write(`event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`);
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
    const input = Array.isArray(parsed.input) ? parsed.input : [];
    const tools = Array.isArray(parsed.tools) ? parsed.tools.map((tool) => tool.name) : [];
    const hasToolResult = JSON.stringify(input).includes("function_call_output");
    const wantsDebug = tools.includes("debug");
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    event(response, { type: "response.created", response: { id: "resp_fake" } });
    if (!hasToolResult && wantsDebug) {
      const item = {
        type: "function_call",
        id: "fc_fake",
        call_id: "call_fake",
        name: "debug",
        arguments: "",
      };
      event(response, { type: "response.output_item.added", output_index: 0, item });
      event(response, {
        type: "response.function_call_arguments.delta",
        output_index: 0,
        delta: JSON.stringify({ action: "status" }),
      });
      event(response, {
        type: "response.output_item.done",
        output_index: 0,
        item: { ...item, arguments: JSON.stringify({ action: "status" }) },
      });
    } else {
      const text = wantsDebug && hasToolResult ? "done" : "no-debug";
      const item = { type: "message", id: "msg_fake", content: [] };
      event(response, { type: "response.output_item.added", output_index: 0, item });
      event(response, { type: "response.output_text.delta", output_index: 0, delta: text });
      event(response, {
        type: "response.output_item.done",
        output_index: 0,
        item: { ...item, content: [{ type: "output_text", text, annotations: [] }] },
      });
    }
    event(response, {
      type: "response.completed",
      response: {
        id: "resp_fake",
        output: [],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    });
    response.end();
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  if (address !== null && typeof address === "object") process.stdout.write(`READY ${address.port}\n`);
});

process.on("SIGTERM", () => server.close(() => process.exit(0)));
