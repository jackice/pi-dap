import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeTuiOutputProvider(pi) {
  const faux = fauxProvider({
    provider: "faux",
    api: "faux",
    models: [{ id: "faux-1", name: "Faux 1", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 4_096 }],
  });
  let phase = 0;
  let thread;
  const textOf = (message) => {
    if (message === undefined) return "";
    if (typeof message.content === "string") return message.content;
    return (message.content ?? []).map((part) => part.text ?? "").join("");
  };
  const lastTool = (context) => textOf([...context.messages].reverse().find((m) => ["tool", "toolResult"].includes(m.role)));
  const factory = (context) => {
    const tools = getCurrentTools(context.messages).map((tool) => tool.name);
    if (!tools.includes("debug")) return fauxAssistantMessage("no-debug");
    const id = /(?:^|\n)(\d+)\t(?:stopped|running|unknown)\t/m.exec(lastTool(context))?.[1];
    if (id !== undefined) thread = Number(id);
    phase += 1;
    if (phase === 1) {
      return fauxAssistantMessage(
        fauxToolCall("debug", {
          action: "launch",
          adapter: "python",
          program: process.env.PI_DAP_TUI_PROGRAM,
          breakpoints: [{ file: process.env.PI_DAP_TUI_PROGRAM, line: Number(process.env.PI_DAP_TUI_LINE ?? "2") }],
        }),
      );
    }
    if (phase === 2) return fauxAssistantMessage(fauxToolCall("debug", { action: "threads" }));
    if (phase === 3) return fauxAssistantMessage(fauxToolCall("debug", { action: "pause", ...(thread === undefined ? {} : { thread }) }));
    if (phase === 4) return fauxAssistantMessage(fauxToolCall("debug", { action: "continue", ...(thread === undefined ? {} : { thread }) }));
    if (phase === 5) return fauxAssistantMessage(fauxToolCall("debug", { action: "output" }));
    if (phase === 6) return fauxAssistantMessage(fauxToolCall("debug", { action: "terminate" }));
    return fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 8 }, () => factory));
  pi.registerProvider(faux.provider);
}
