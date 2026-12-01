import { spawn } from "node:child_process";
import { join } from "node:path";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = join(process.cwd(), "test", "fixtures");
const fixture = join(root, "fake-dap-adapter.mjs");
const resolved: ResolvedAdapter = { id: "python", command: [process.execPath, fixture], source: "config" };

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1] ?? 0;
}

const connection = await establishConnection(resolved, { cwd: root });
if (!connection.ok) throw new Error(connection.message);
const session = new DebugSession({
  identity: { owner: "bench", id: "bench", generation: 1, root },
  adapter: resolved,
  descriptor: adapterFor("python"),
  client: connection.connection.client,
  ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
  startupTimeoutMs: 10_000,
});
await session.startLaunch({
  program: join(root, "fake.py"),
  args: [],
  cwd: root,
  stopOnEntry: true,
  breakpoints: {},
});
await new Promise((resolve) => setTimeout(resolve, 100));

const samples: number[] = [];
for (let index = 0; index < 200; index += 1) {
  const started = performance.now();
  const result = await session.getThreads();
  if (result.status !== "ok") throw new Error(`bench request failed: ${result.status}`);
  samples.push(performance.now() - started);
}
const startupSamples: number[] = [];
for (let index = 0; index < 10; index += 1) {
  const started = performance.now();
  const child = spawn(process.execPath, [fixture, "--mode=normal"], { stdio: ["pipe", "pipe", "ignore"] });
  await new Promise<void>((resolve) => child.once("spawn", () => resolve()));
  startupSamples.push(performance.now() - started);
  child.kill("SIGKILL");
}
await session.requestCleanup("bench");
session.dispose();

console.log(
  JSON.stringify(
    {
      env: { node: process.version, platform: process.platform, arch: process.arch },
      warmForwardP95Ms: Number(p95(samples).toFixed(2)),
      warmForwardSamples: samples.length,
      adapterSpawnP95Ms: Number(p95(startupSamples).toFixed(2)),
      adapterSpawnSamples: startupSamples.length,
    },
    null,
    2,
  ),
);
