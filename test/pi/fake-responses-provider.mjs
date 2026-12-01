export default function fakeResponsesProvider(pi) {
  pi.registerProvider("fake-responses", {
    name: "Fake Responses",
    baseUrl: process.env.PI_FAKE_RESPONSES_BASE,
    apiKey: "test-key",
    api: "openai-responses",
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
