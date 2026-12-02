import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeTuiNewSessionProvider(pi) {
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
  let phase = 0;
  const factory = (context) => {
    const tools = getCurrentTools(context.messages).map((tool) => tool.name);
    if (!tools.includes("debug")) return fauxAssistantMessage("no-debug");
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
    if (phase === 1) {
      phase = 2;
      return fauxAssistantMessage("launched");
    }
    if (phase === 2) {
      phase = 3;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "status" }));
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 8 }, () => factory));
  pi.registerProvider(faux.provider);
}
