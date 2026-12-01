import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeTuiProvider(pi) {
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
  let thread;
  const toolText = (message) => {
    if (message === undefined) return "";
    if (typeof message.content === "string") return message.content;
    return (message.content ?? []).map((part) => part.text ?? "").join("");
  };
  const lastTool = (context) => toolText([...context.messages].reverse().find((message) => ["tool", "toolResult"].includes(message.role)));
  const uuid = (text, anchor) => {
    const source = anchor === undefined ? text : text.split("\n").find((line) => line.includes(anchor)) ?? "";
    const match = /\[([0-9a-f-]{36})\]/.exec(source);
    return match?.[1];
  };
  const threadId = (text) => {
    const match = /(?:^|\n)(\d+)\t(?:stopped|running|unknown)\t/m.exec(text);
    return match?.[1];
  };
  const factory = (context) => {
    const tools = getCurrentTools(context.messages).map((tool) => tool.name);
    if (!tools.includes("debug")) return fauxAssistantMessage("no-debug");
    const previous = lastTool(context);
    if (phase === 0) {
      phase = 1;
      return fauxAssistantMessage(
        fauxToolCall("debug", {
          action: "launch",
          adapter: "python",
          program: process.env.PI_DAP_TUI_PROGRAM,
          breakpoints: [{ file: process.env.PI_DAP_TUI_PROGRAM, line: Number(process.env.PI_DAP_TUI_LINE ?? "3") }],
        }),
      );
    }
    if (phase === 1) {
      phase = 2;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "status" }));
    }
    if (phase === 2) {
      phase = 3;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "threads" }));
    }
    if (phase === 3) {
      const id = threadId(previous);
      if (id !== undefined) thread = Number(id);
      if (previous.includes("(stopped)")) {
        phase = 4;
        return fauxAssistantMessage(
          fauxToolCall("debug", { action: "stack_trace", ...(id === undefined ? {} : { thread: Number(id) }) }),
        );
      }
      phase = 4;
      return fauxAssistantMessage(
        fauxToolCall("debug", { action: "pause", ...(id === undefined ? {} : { thread: Number(id) }) }),
      );
    }
    if (phase === 4) {
      phase = 5;
      const id = threadId(previous);
      return fauxAssistantMessage(
        fauxToolCall("debug", { action: "stack_trace", ...(id === undefined ? {} : { thread: Number(id) }) }),
      );
    }
    if (phase === 5) {
      phase = 6;
      const handle = uuid(previous);
      return fauxAssistantMessage(fauxToolCall("debug", { action: "scopes", ...(handle === undefined ? {} : { handle }) }));
    }
    if (phase === 6) {
      phase = 7;
      const handle = uuid(previous, "Locals");
      return fauxAssistantMessage(
        fauxToolCall("debug", { action: "variables", ...(handle === undefined ? {} : { handle }) }),
      );
    }
    if (phase === 7) {
      phase = 8;
      return fauxAssistantMessage(
        fauxToolCall("debug", {
          action: "set_breakpoint",
          file: process.env.PI_DAP_TUI_PROGRAM,
          line: Number(process.env.PI_DAP_TUI_LINE ?? "3"),
        }),
      );
    }
    if (phase === 8) {
      phase = 9;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "continue", ...(thread === undefined ? {} : { thread }) }));
    }
    if (phase === 9) {
      phase = 10;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "status" }));
    }
    if (phase === 10) {
      phase = 11;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "output" }));
    }
    if (phase === 11) {
      phase = 12;
      return fauxAssistantMessage(fauxToolCall("debug", { action: "terminate" }));
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses(Array.from({ length: 14 }, () => factory));
  pi.registerProvider(faux.provider);
}
