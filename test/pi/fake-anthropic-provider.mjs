export default function fakeAnthropicProvider(pi) {
  pi.registerProvider("fake-anthropic", {
    name: "Fake Anthropic",
    baseUrl: process.env.PI_FAKE_ANTHROPIC_BASE,
    apiKey: "test-key",
    api: "anthropic-messages",
    models: [
      {
        id: "fake-1",
        name: "Fake 1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000,
        maxTokens: 4_096,
      },
    ],
  });
}
