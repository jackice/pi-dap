import { appendFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fake1000Provider(pi) {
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
  let calls = 0;
  const factory = (context) => {
    const tools = getCurrentTools(context.messages);
    if (process.env.PI_DAP_CAPTURE !== undefined) {
      appendFileSync(
        process.env.PI_DAP_CAPTURE,
        `${JSON.stringify({ call: calls, toolNames: tools.map((tool) => tool.name) })}\n`,
      );
    }
    calls += 1;
    if (calls === 1 && tools.some((tool) => tool.name === "debug")) {
      return fauxAssistantMessage(
        Array.from({ length: 1_000 }, () => fauxToolCall("debug", { action: "status" })),
      );
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 4 }, () => factory));
  pi.registerProvider(faux.provider);
}
