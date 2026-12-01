export default function fakeHttpProvider(pi) {
  pi.registerProvider("fake-http", {
    name: "Fake HTTP",
    baseUrl: process.env.PI_FAKE_HTTP_BASE,
    apiKey: "test-key",
    api: "openai-completions",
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
