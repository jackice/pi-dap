import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeTuiStoppedProvider(pi) {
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
          action: process.env.PI_DAP_TUI_ACTION ?? "launch",
          adapter: "python",
          ...(process.env.PI_DAP_TUI_PROFILE === undefined ? {} : { profile: process.env.PI_DAP_TUI_PROFILE }),
          ...(process.env.PI_DAP_TUI_PROGRAM === undefined ? {} : { program: process.env.PI_DAP_TUI_PROGRAM }),
          ...(process.env.PI_DAP_TUI_BREAKPOINT === undefined
            ? {}
            : {
                breakpoints: [
                  { file: process.env.PI_DAP_TUI_BREAKPOINT, line: Number(process.env.PI_DAP_TUI_LINE ?? "9") },
                ],
              }),
        }),
      );
    }
    if (phase === 1) {
      phase = 2;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "status" }));
    }
    if (phase === 2) {
      phase = 3;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "terminate" }));
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 5 }, () => factory));
  pi.registerProvider(faux.provider);
}
