import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeTuiCompactProvider(pi) {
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
        maxTokens: 512,
      },
    ],
  });
  let phase = 0;
  const factory = (context) => {
    const tools = getCurrentTools(context.messages).map((tool) => tool.name);
    if (!tools.includes("debug")) return fauxAssistantMessage("debug-absent");
    if (phase === 0) {
      phase = 1;
      return fauxAssistantMessage(
        fauxToolCall("debug", {
          action: "launch",
          adapter: "python",
          program: process.env.PI_DAP_TUI_PROGRAM,
        }),
      );
    }
    return fauxAssistantMessage("context ".repeat(2_000));
  };
  faux.setResponses(Array.from({ length: 12 }, () => factory));
  pi.registerProvider(faux.provider);
}
