import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { establishConnection } from "../../src/adapters/transport.js";
import { adapterFor } from "../../src/adapters/registry.js";
import type { ResolvedAdapter } from "../../src/adapters/resolve.js";
import { DebugSession } from "../../src/core/session.js";

const root = fileURLToPath(new URL("../fixtures", import.meta.url));
const fixture = join(root, "fake-dap-adapter.mjs");
const resolved: ResolvedAdapter = { id: "python", command: [process.execPath, fixture], source: "config" };

async function once(index: number): Promise<void> {
  const connection = await establishConnection(resolved, { cwd: root });
  if (!connection.ok) throw new Error(connection.message);
  const session = new DebugSession({
    identity: { owner: "stress", id: `s${index}`, generation: index, root },
    adapter: resolved,
    descriptor: adapterFor("python"),
    client: connection.connection.client,
    ...(connection.connection.process === undefined ? {} : { process: connection.connection.process }),
    startupTimeoutMs: 10_000,
  });
  const launched = await session.startLaunch({
    program: join(root, "fake.py"),
    args: [],
    cwd: root,
    stopOnEntry: index % 2 === 0,
    breakpoints: {},
  });
  if (launched.status !== "ok") throw new Error(`launch failed: ${launched.status}`);
  const cleanup = await session.requestCleanup(`iteration-${index}`);
  if (cleanup.residual.length > 0) throw new Error(`residual: ${cleanup.residual.join("; ")}`);
  session.dispose();
}

describe("lifecycle stress", () => {
  it("runs 100 start/cleanup cycles with no residual processes", async () => {
    for (let index = 0; index < 100; index += 1) await once(index);
    expect(true).toBe(true);
  }, 120_000);
});
