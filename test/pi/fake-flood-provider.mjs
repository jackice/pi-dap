import { appendFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeFloodProvider(pi) {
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
        contextWindow: 200_000,
        maxTokens: 4_096,
      },
    ],
  });
  let phase = 0;
  const record = (tools) => {
    if (process.env.PI_DAP_CAPTURE !== undefined) {
      appendFileSync(
        process.env.PI_DAP_CAPTURE,
        `${JSON.stringify({ call: phase, toolNames: tools.map((tool) => tool.name) })}\n`,
      );
    }
  };
  const factory = (context) => {
    const tools = getCurrentTools(context.messages);
    record(tools);
    if (!tools.some((tool) => tool.name === "debug")) return fauxAssistantMessage("no-debug");
    if (phase === 0) {
      phase = 1;
      return fauxAssistantMessage(
        fauxToolCall("debug", {
          action: "launch",
          adapter: "python",
          program: process.env.PI_DAP_FLOOD_PROGRAM,
        }),
      );
    }
    if (phase === 1) {
      phase = 2;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "output" }));
    }
    if (phase === 2) {
      phase = 3;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "terminate" }));
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 6 }, () => factory));
  pi.registerProvider(faux.provider);
}
