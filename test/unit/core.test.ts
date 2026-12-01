import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import { BreakpointStore } from "../../src/core/breakpoints.js";
import { CursorStore } from "../../src/core/cursors.js";
import { HandleStore } from "../../src/core/handles.js";
import { OutputRing, boundText, clipValue } from "../../src/core/result.js";
import { compilePathMappings } from "../../src/core/paths.js";
import { DebugPolicy, matchesPreauthorization } from "../../src/core/policy.js";
import { parseConfig } from "../../src/config.js";
import type { SessionIdentity } from "../../src/core/types.js";

const identity: SessionIdentity = { owner: "o", id: "s", generation: 3, root: "/work" };
const otherIdentity: SessionIdentity = { owner: "o", id: "other", generation: 3, root: "/work" };

describe("bounded text", () => {
  it("truncates at UTF-8 boundaries", () => {
    const result = boundText("中文ab", 7);
    expect(result.truncated).toBe(true);
    expect(result.text).toBe("中文a");
    expect(result.originalBytes).toBe(8);
  });

  it("clips long values by characters", () => {
    expect(clipValue("abcdef", 3)).toBe("abc…");
  });
});

describe("OutputRing", () => {
  it("tracks byte offsets and reports lost cursors", () => {
    const ring = new OutputRing(16);
    ring.append("stdout", "0123456789");
    ring.append("stderr", "abcdefghij");
    const slice = ring.read(0, 8);
    expect(slice.lost).toBe(true);
    expect(slice.chunks[0]?.stream).toBe("stderr");
    expect(slice.totalBytes).toBe(20);
    expect(slice.nextCursor).toBeDefined();
  });

  it("keeps the tail of a single oversized chunk", () => {
    const ring = new OutputRing(8);
    ring.append("stdout", "abcdefghij");
    const slice = ring.read(0, 100);
    expect(slice.chunks.map((chunk) => chunk.text).join("")).toBe("cdefghij");
    expect(slice.lost).toBe(true);
  });
});

describe("HandleStore", () => {
  it("binds handles to session, stop epoch and kind", () => {
    const store = new HandleStore();
    store.beginStop(1);
    const handle = store.issue("frame", 7, identity)!;
    expect(store.resolve(handle, identity, ["frame"]).ok).toBe(true);
    expect(store.resolve(handle, otherIdentity, ["frame"])).toMatchObject({ ok: false, code: "E_STALE_HANDLE" });
    expect(store.resolve(handle, identity, ["scope"])).toMatchObject({ ok: false });
    store.beginStop(2);
    expect(store.resolve(handle, identity, ["frame"])).toMatchObject({ ok: false });
  });

  it("invalidates references after resume", () => {
    const store = new HandleStore();
    store.beginStop(1);
    const handle = store.issue("variable", 9, identity)!;
    store.invalidate();
    expect(store.resolve(handle, identity, ["variable"])).toMatchObject({ ok: false });
  });

  it("caps handles per stop and reports overflow", () => {
    const store = new HandleStore();
    store.beginStop(1);
    let issued = 0;
    for (let index = 0; index < 3000; index += 1) if (store.issue("variable", index, identity) !== undefined) issued += 1;
    expect(issued).toBe(2048);
    expect(store.overflow).toBe(true);
  });
});

describe("CursorStore", () => {
  it("binds cursors to action, object and stop epoch", () => {
    const store = new CursorStore();
    const token = store.issue(
      { owner: "o", session: "s", generation: 3, action: "variables", object: "handle:x", stopEpoch: 1, referenceRevision: 2 },
      10,
    );
    expect(
      store.resolve(token, { owner: "o", session: "s", generation: 3, action: "variables", object: "handle:x", stopEpoch: 1, referenceRevision: 2 }),
    ).toMatchObject({ ok: true });
    expect(
      store.resolve(token, { owner: "o", session: "s", generation: 3, action: "stack_trace", object: "handle:x" }),
    ).toMatchObject({ ok: false, code: "E_CURSOR" });
    expect(
      store.resolve(token, { owner: "o", session: "s", generation: 3, action: "variables", object: "handle:x", stopEpoch: 2 }),
    ).toMatchObject({ ok: false, code: "E_STALE_CURSOR" });
  });

  it("expires cursors after the TTL", () => {
    vi.useFakeTimers();
    const store = new CursorStore(1_000);
    const token = store.issue({ owner: "o", session: "s", generation: 1, action: "stack_trace", object: "thread:1" }, 0);
    vi.setSystemTime(Date.now() + 2_000);
    expect(store.resolve(token, { owner: "o", session: "s", generation: 1, action: "stack_trace", object: "thread:1" })).toMatchObject({
      ok: false,
      code: "E_CURSOR",
    });
    vi.useRealTimers();
  });
});

describe("BreakpointStore", () => {
  it("sends the full set and ignores stale revisions", () => {
    const store = new BreakpointStore();
    const first = store.set("/a.py", 10);
    expect(first.ok).toBe(true);
    const revision = first.ok ? first.revision : 0;
    store.set("/a.py", 3);
    store.set("/a.py", 10);
    expect(store.lines("/a.py")).toEqual([3, 10]);
    expect(store.confirm("/a.py", revision, [], "confirmed")).toBe(false);
    expect(store.confirm("/a.py", store.currentRevision, [{ path: "/a.py", requestedLine: 3, verified: true }], "confirmed")).toBe(true);
    store.remove("/a.py", 3);
    store.remove("/a.py", 10);
    expect(store.snapshot("/a.py").lines).toEqual([]);
  });

  it("enforces per-file and per-session limits", () => {
    const store = new BreakpointStore();
    for (let line = 1; line <= 20; line += 1) expect(store.set("/a.py", line).ok).toBe(true);
    expect(store.set("/a.py", 21)).toMatchObject({ ok: false, code: "E_LIMIT" });
    for (let file = 0; file < 4; file += 1) {
      for (let line = 1; line <= 20; line += 1) store.set(`/f${file}.py`, line);
    }
    expect(store.set("/extra.py", 1)).toMatchObject({ ok: false });
  });
});

describe("path mappings", () => {
  it("uses longest segment prefix and rejects escape/duplicates", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-map-")));
    await mkdir(join(root, "svc"), { recursive: true });
    const ok = await compilePathMappings(root, [
      { debugPrefix: "/remote", localRoot: "." },
      { debugPrefix: "/remote/svc", localRoot: "svc" },
    ]);
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.mapping.toLocal("/remote/svc/main.py")).toBe(join(root, "svc", "main.py"));
    expect(ok.mapping.toLocal("/remote/other/main.py")).toBe(join(root, "other", "main.py"));
    expect(ok.mapping.toLocal("/remote/../etc/passwd")).toBeUndefined();
    expect(ok.mapping.toRemote(join(root, "svc", "main.py"))).toBe("/remote/svc/main.py");

    const duplicate = await compilePathMappings(root, [
      { debugPrefix: "/remote", localRoot: "." },
      { debugPrefix: "/remote", localRoot: "." },
    ]);
    expect(duplicate).toMatchObject({ ok: false, code: "E_SOURCE_MAPPING" });

    const outside = await compilePathMappings(root, [{ debugPrefix: "/r", localRoot: "../" }]);
    expect(outside).toMatchObject({ ok: false });
  });
});

describe("config parsing", () => {
  it("accepts a valid profile set and rejects invalid preauthorizations", () => {
    const parsed = parseConfig({
      ui: "auto",
      startupTimeoutMs: 30_000,
      adapters: { python: { command: ["python3", "-m", "debugpy.adapter"] } },
      profiles: {
        api: {
          request: "attach",
          adapter: "python",
          host: "127.0.0.1",
          port: 5678,
          targetIdentity: { uid: 501, pid: 42, startIdentity: "Mon Nov 30 10:00:00 2026" },
          listenerIdentity: { uid: 501, pid: 42, startIdentity: "Mon Nov 30 10:00:00 2026" },
          connectionRef: "fixture-1",
        },
      },
      preauthorizations: [
        { action: "attach", workspaceRoot: "/work", profile: "api", expiresAt: "2030-01-01T00:00:00Z" },
        { action: "attach", workspaceRoot: "/work", profile: "api", expiresAt: "not-a-date" },
      ],
    });
    expect(parsed.config.profiles?.api?.request).toBe("attach");
    expect(parsed.config.preauthorizations).toHaveLength(1);
    expect(parsed.diagnostics.some((message) => message.includes("expiresAt"))).toBe(true);
  });

  it("accepts PID attach profiles and rejects pid with endpoint fields", () => {
    const valid = parseConfig({
      profiles: {
        go: {
          request: "attach",
          adapter: "go",
          pid: 4242,
          targetIdentity: { uid: 501, pid: 4242, startIdentity: "start" },
          connectionRef: "ref",
        },
      },
    });
    expect(valid.config.profiles?.go).toMatchObject({ request: "attach", pid: 4242 });
    expect(valid.diagnostics).toEqual([]);
    const conflict = parseConfig({
      profiles: { bad: { request: "attach", adapter: "go", pid: 1, host: "127.0.0.1", port: 1 } },
    });
    expect(conflict.config.profiles?.bad).toBeUndefined();
    expect(conflict.diagnostics.some((message) => message.includes("mutually exclusive"))).toBe(true);
  });

  it("rejects unknown adapters and out-of-range timeouts", () => {
    const parsed = parseConfig({ startupTimeoutMs: 500_000, adapters: { ruby: { command: ["rdbg"] } } });
    expect(parsed.diagnostics).toHaveLength(2);
    expect(parsed.config.adapters).toBeUndefined();
  });
});

describe("AdapterResolver", () => {
  it("prefers user configuration, then PATH, and caches results", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-dap-bin-"));
    await writeFile(join(dir, "dlv"), "#!/bin/sh\n", { mode: 0o755 });
    const resolver = new AdapterResolver({
      env: { PATH: dir },
      overrides: {},
      cacheTtlMs: 60_000,
    });
    const go = await resolver.resolve("go");
    expect(go?.command[0]).toBe(join(dir, "dlv"));
    expect(go?.source).toBe("path");
    await writeFile(join(dir, "dlv"), "changed", { mode: 0o755 });
    expect((await resolver.resolve("go"))?.command[0]).toBe(join(dir, "dlv"));
    resolver.clear();
    expect(await resolver.resolve("go")).toBeDefined();
  });

  it("honors Mason fallback and explicit commands", async () => {
    const mason = await mkdtemp(join(tmpdir(), "pi-dap-mason-"));
    await writeFile(join(mason, "lldb-dap"), "#!/bin/sh\n", { mode: 0o755 });
    const resolver = new AdapterResolver({ env: { PATH: "" }, masonBin: mason, pathDirs: [] });
    const rust = await resolver.resolve("rust");
    expect(rust?.source).toBe("mason");

    const configured = new AdapterResolver({
      env: { PATH: "" },
      pathDirs: [],
      overrides: { python: { command: ["/opt/python", "-m", "debugpy.adapter"] } },
    });
    expect((await configured.resolve("python"))?.command).toEqual(["/opt/python", "-m", "debugpy.adapter"]);
  });
});

describe("DebugPolicy", () => {
  it("only declares when bridge, role and intent agree", () => {
    const policy = new DebugPolicy();
    expect(policy.canDeclare()).toBe(false);
    policy.reconcile("scope-1", true);
    expect(policy.check("scope-1")).toBe(false);
    expect(policy.setIntent(true)).toBe(true);
    expect(policy.check("scope-1")).toBe(true);
    policy.reconcile("scope-1", false);
    expect(policy.canDeclare()).toBe(false);
    expect(policy.check("scope-1")).toBe(false);
  });

  it("revokes attach and evaluate grants on scope changes", () => {
    const policy = new DebugPolicy();
    policy.reconcile("scope-1", true);
    policy.setIntent(true);
    const generation = policy.currentGeneration;
    policy.authorizeAttach({
      owner: "o",
      scopeId: "scope-1",
      profile: "api",
      workspaceRoot: "/work",
      generation,
      targetKey: "t",
    });
    policy.authorizeEvaluate(generation);
    expect(policy.canEvaluate(generation)).toBe(true);
    policy.reconcile("scope-2", true);
    expect(policy.canEvaluate(generation)).toBe(false);
    expect(
      policy.consumeAttach({ owner: "o", scopeId: "scope-1", profile: "api", generation, targetKey: "t" }),
    ).toBe(false);
  });

  it("requires exact, unexpired preauthorization matches", () => {
    const target = { uid: 501, pid: 42, startIdentity: "start" };
    const entry = {
      action: "attach" as const,
      workspaceRoot: "/work",
      profile: "api",
      expiresAt: "2030-01-01T00:00:00Z",
      targetIdentity: target,
      connectionRef: "ref",
    };
    const context = { workspaceRoot: "/work", profile: "api", target, connectionRef: "ref", now: Date.parse("2029-01-01T00:00:00Z") };
    expect(matchesPreauthorization(entry, context)).toBe(true);
    expect(matchesPreauthorization(entry, { ...context, profile: "other" })).toBe(false);
    expect(matchesPreauthorization(entry, { ...context, connectionRef: "other" })).toBe(false);
    expect(matchesPreauthorization(entry, { ...context, now: Date.parse("2031-01-01T00:00:00Z") })).toBe(false);
  });
});
