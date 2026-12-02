import { appendFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeProvider(pi) {
  const faux = fauxProvider({
    provider: "faux",
    api: "faux",
    models: [
      {
        id: "faux-1",
        name: "Faux 1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 4_096,
      },
    ],
  });
  let calls = 0;
  faux.setResponses([
    (context) => {
      const tools = getCurrentTools(context.messages);
      const capture = process.env.PI_DAP_CAPTURE;
      if (capture !== undefined) {
        appendFileSync(
          capture,
          `${JSON.stringify({
            call: calls,
            tools: tools.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
            toolNames: tools.map((tool) => tool.name),
            messages: context.messages,
          })}\n`,
        );
      }
      calls += 1;
      const hold = process.env.PI_ACTIVATION_HOLD_MS;
      if (hold !== undefined && calls === 1) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(hold));
      }
      if (calls === 1 && tools.some((tool) => tool.name === "debug")) {
        return fauxAssistantMessage(fauxToolCall("debug", { action: "status" }));
      }
      return fauxAssistantMessage(tools.some((tool) => tool.name === "debug") ? "done" : "no-debug");
    },
    (context) => {
      const tools = getCurrentTools(context.messages);
      const capture = process.env.PI_DAP_CAPTURE;
      if (capture !== undefined) {
        appendFileSync(
          capture,
          `${JSON.stringify({
            call: calls,
            tools: tools.map((tool) => ({ name: tool.name, parameters: tool.parameters })),
            toolNames: tools.map((tool) => tool.name),
            messages: context.messages,
          })}\n`,
        );
      }
      calls += 1;
      return fauxAssistantMessage("done");
    },
  ]);
  pi.registerProvider(faux.provider);
}
