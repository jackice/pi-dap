import { fauxAssistantMessage, fauxProvider, getCurrentTools } from "@earendil-works/pi-ai";

export default function fakeTuiCapabilityProvider(pi) {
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
  const factory = (context) => {
    const tools = getCurrentTools(context.messages).map((tool) => tool.name);
    return fauxAssistantMessage(tools.includes("debug") ? "debug-present" : "debug-absent");
  };
  faux.setResponses(Array.from({ length: 12 }, () => factory));
  pi.registerProvider(faux.provider);
}
