import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DebugService } from "../../src/core/service.js";
import { DebugSession } from "../../src/core/session.js";
import { createDapExtension, type DapExtensionOptions } from "../../src/pi/bridge.js";
import { readProcessIdentity } from "../../src/platform/process.js";

const fixturePath = fileURLToPath(new URL("../fixtures/fake-dap-adapter.mjs", import.meta.url));

interface Harness {
  pi: FakePi;
  tool: ToolDefinitionLike;
  agentDir: string;
  root: string;
  commands: Map<string, (args: string, ctx: FakeContext) => Promise<void>>;
}

interface FakeContext {
  cwd: string;
  isProjectTrusted(): boolean;
  hasUI: boolean;
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    notify(message: string, level?: string): void;
  };
  signal?: AbortSignal;
  notifications: string[];
}

interface ToolDefinitionLike {
  name: string;
  defaultActive?: boolean;
  prepareLoadout?: (loadout: unknown) => { hiddenDeclarations?: readonly string[] } | undefined;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details?: unknown; isError?: boolean }>;
}

class FakePi {
  readonly events = new EventBus();
  readonly tools = new Map<string, ToolDefinitionLike>();
  readonly handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void>>>();
  activeTools: string[] = ["read", "bash"];
  flag = false;

  registerTool(tool: ToolDefinitionLike): void {
    this.tools.set(tool.name, tool);
  }

  registerCommand(name: string, definition: { handler: (args: string, ctx: FakeContext) => Promise<void> }): void {
    this.commands.set(name, definition.handler);
  }

  readonly commands = new Map<string, (args: string, ctx: FakeContext) => Promise<void>>();

  registerFlag(): void {
    // no-op
  }

  getFlag(): boolean {
    return this.flag;
  }

  on(event: string, handler: (event: unknown, ctx: unknown) => Promise<void>): () => void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => undefined;
  }

  getActiveTools(): string[] {
    return [...this.activeTools];
  }

  setActiveTools(names: string[]): void {
    this.activeTools = [...names];
  }

  getCommands(): Array<{ name: string; sourceInfo: { source: string; path: string } }> {
    return [];
  }

  async fire(event: string, payload: unknown, ctx: FakeContext): Promise<void> {
    for (const handler of this.handlers.get(event) ?? []) await handler(payload, ctx);
  }
}

class EventBus {
  private readonly listeners = new Map<string, Array<(data: unknown) => void>>();

  on(channel: string, handler: (data: unknown) => void): () => void {
    const list = this.listeners.get(channel) ?? [];
    list.push(handler);
    this.listeners.set(channel, list);
    return () => {
      const current = this.listeners.get(channel) ?? [];
      this.listeners.set(channel, current.filter((entry) => entry !== handler));
    };
  }

  emit(channel: string, data: unknown): void {
    for (const handler of this.listeners.get(channel) ?? []) handler(data);
  }
}

async function harness(config?: Record<string, unknown>, enabled = true, createService?: DapExtensionOptions["createService"]): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "pi-dap-bridge-"));
  const agentDir = await mkdtemp(join(tmpdir(), "pi-dap-agent-"));
  if (config !== undefined) await writeFile(join(agentDir, "dap.json"), JSON.stringify(config), "utf8");
  await writeFile(join(root, "main.py"), "print('hi')\n", "utf8");
  const pi = new FakePi();
  createDapExtension({ agentDir, enabled, ...(createService === undefined ? {} : { createService }) })(pi as never);
  const tool = pi.tools.get("debug");
  if (tool === undefined) throw new Error("debug tool not registered");
  return { pi, tool, agentDir, root, commands: pi.commands };
}

function context(root: string): FakeContext {
  const notifications: string[] = [];
  return {
    cwd: root,
    isProjectTrusted: () => true,
    hasUI: true,
    signal: new AbortController().signal,
    notifications,
    ui: {
      confirm: async () => true,
      notify: (message) => notifications.push(message),
    },
  };
}

function host(bus: EventBus, scopeId: string, eligible = true): void {
  let confirmed = false;
  bus.on("pi-dap:policy:v1:reconcile", (data) => {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    if (record.scopeId !== scopeId) return;
    confirmed = true;
    (record.reply as (value: unknown) => void)({ scopeId, enabled: Boolean(record.eligible) });
  });
  bus.on("pi-dap:policy:v1:check", (data) => {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    if (record.scopeId !== scopeId) return;
    (record.reply as (value: unknown) => void)({ scopeId, eligible: confirmed && eligible });
  });
}

function reconcile(bus: EventBus, scopeId: string, eligible = true): void {
  bus.emit("pi-dap:policy:v1:reconcile", { scopeId, eligible, reply: () => undefined });
}

function serialHost(bus: EventBus, scopeId: string, serial: number, eligible = true): { replies: boolean[] } {
  const replies: boolean[] = [];
  bus.on("pi-dap:policy:v1:reconcile", (data) => {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    if (record.scopeId !== scopeId || record.sessionSerial !== serial) return;
    replies.push(Boolean(record.eligible));
  });
  bus.on("pi-dap:policy:v1:check", (data) => {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    if (record.scopeId !== scopeId) return;
    (record.reply as (value: unknown) => void)({ scopeId, eligible });
  });
  return { replies };
}

function emitSerial(bus: EventBus, scopeId: string, serial: number, eligible = true): boolean[] {
  const replies: boolean[] = [];
  bus.emit("pi-dap:policy:v1:reconcile", {
    scopeId,
    eligible,
    sessionSerial: serial,
    reply: (value: unknown) => {
      const record = value as { enabled?: boolean };
      replies.push(record.enabled === true);
    },
  });
  return replies;
}

async function logCommands(path: string): Promise<string[]> {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => (JSON.parse(line) as { command?: string }).command ?? "");
  } catch {
    return [];
  }
}

async function waitForLogCommand(path: string, command: string, count = 1): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const commands = await logCommands(path);
    if (commands.filter((entry) => entry === command).length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`command ${command} was not observed`);
}

async function waitForToolState(tool: ToolDefinitionLike, ctx: FakeContext, state: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const status = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    if (status.content[0]?.text.includes(`state: ${state}`)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`state ${state} was not observed`);
}

function rotatingHost(bus: EventBus, serial: number): { emit(scopeId: string): void; changed: string[] } {
  let currentScope = "";
  const changed: string[] = [];
  bus.on("pi-dap:policy:v1:reconcile", (data) => {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    if (record.sessionSerial !== serial || typeof record.scopeId !== "string") return;
    currentScope = record.scopeId;
    (record.reply as (value: unknown) => void)({ scopeId: record.scopeId, enabled: false });
  });
  bus.on("pi-dap:policy:v1:check", (data) => {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    if (record.scopeId !== currentScope) return;
    (record.reply as (value: unknown) => void)({ scopeId: currentScope, eligible: true });
  });
  bus.on("pi-dap:policy:v1:changed", (data) => {
    if (typeof data !== "object" || data === null) return;
    const record = data as Record<string, unknown>;
    if (record.scopeId === currentScope) changed.push(currentScope);
  });
  return {
    emit(scopeId) {
      currentScope = scopeId;
      bus.emit("pi-dap:policy:v1:reconcile", {
        scopeId,
        eligible: true,
        sessionSerial: serial,
        reply: () => undefined,
      });
    },
    changed,
  };
}

describe("Pi bridge", () => {
  it("registers an inactive tool with a hidden declaration", async () => {
    const { tool } = await harness();
    expect(tool.defaultActive).toBe(false);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
  });

  it("denies execution without a host reconcile", async () => {
    const { tool, root } = await harness();
    const result = await tool.execute("id", { action: "status" }, undefined, undefined, context(root));
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("disabled");
  });

  it("does not re-enable from the startup flag on resume", async () => {
    const { pi, tool, root } = await harness(undefined, false);
    pi.flag = true;
    await pi.fire("session_start", { type: "session_start", reason: "resume" }, context(root));
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
  });

  it("enables after reconcile and /dap on, then reports status", async () => {
    const { pi, tool, root, commands } = await harness({
      adapters: { python: { command: [process.execPath, fixturePath] } },
    });
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
    const status = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    expect(status.isError).toBeUndefined();
    expect(status.content[0]?.text).toContain("state: terminated");
  });

  it("launches through the tool and terminates the owned process", async () => {
    const { pi, tool, root, commands } = await harness({
      adapters: { python: { command: [process.execPath, fixturePath] } },
    });
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    const launched = await tool.execute(
      "id",
      { action: "launch", adapter: "python", program: join(root, "main.py"), args: [], breakpoints: [{ file: join(root, "main.py"), line: 2 }] },
      undefined,
      undefined,
      ctx,
    );
    expect(launched.isError).toBeUndefined();
    expect(launched.content[0]?.text).toContain("launch — status: ok");
    expect(launched.details).toMatchObject({ kind: "pi-dap", version: 1, action: "launch" });
    const busy = await tool.execute("id", { action: "launch", adapter: "python", program: join(root, "main.py") }, undefined, undefined, ctx);
    expect(busy.isError).toBe(true);
    expect(busy.content[0]?.text).toContain("E_BUSY");
    const terminated = await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
    expect(terminated.content[0]?.text).toContain("adapter: released");
  });

  it("does not re-enable from a stale scope notification", async () => {
    const { pi, tool, root, commands } = await harness();
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();

    reconcile(pi.events, "scope-2", true);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });

    reconcile(pi.events, "scope-1", true);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
    const denied = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    expect(denied.isError).toBe(true);
  });

  it("applies duplicate host reconciles idempotently", async () => {
    const { pi, tool, root, commands } = await harness();
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
    reconcile(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const status = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    expect(status.isError).toBeUndefined();
  });

  it("revokes and cleans up on compaction/tree, then requires a new host scope", async () => {
    const { pi, tool, root, commands } = await harness({
      adapters: { python: { command: [process.execPath, fixturePath] } },
    });
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    const launched = await tool.execute(
      "id",
      { action: "launch", adapter: "python", program: join(root, "main.py") },
      undefined,
      undefined,
      ctx,
    );
    expect(launched.isError).toBeUndefined();

    await pi.fire("session_before_compact", { type: "session_before_compact" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
    const denied = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    expect(denied.isError).toBe(true);

    host(pi.events, "scope-2");
    reconcile(pi.events, "scope-2");
    await commands.get("dap")!("on", ctx);
    const relaunched = await tool.execute(
      "id",
      { action: "launch", adapter: "python", program: join(root, "main.py") },
      undefined,
      undefined,
      ctx,
    );
    expect(relaunched.isError).toBeUndefined();
    await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);

    await pi.fire("session_tree", { type: "session_tree" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
  });

  it("requires UI confirmation bound to a pending external detach residue", async () => {
    let service: DebugService | undefined;
    const acknowledgements: boolean[] = [];
    const { pi, tool, root, commands } = await harness(undefined, true, (options) => {
      const real = new DebugService(options);
      const original = real.terminate.bind(real);
      real.terminate = async (acknowledgeDetach = false) => {
        acknowledgements.push(acknowledgeDetach);
        return original(acknowledgeDetach);
      };
      service = real;
      return real;
    });
    const setExternalResidue = (sessionId: string): void => {
      if (service === undefined) throw new Error("service not created");
      const internal = service as unknown as { residueValue?: unknown; residueSession?: unknown };
      internal.residueValue = {
        sessionId,
        adapter: "python",
        state: "cleanup_failed",
        result: {
          session: "released",
          adapter: "released",
          target: "unknown",
          residual: ["external target disconnect failed: refused"],
        },
      };
      internal.residueSession = {
        sessionId,
        externalTarget: true,
        descriptor: { id: "python" },
        state: "cleanup_failed",
        dispose: () => undefined,
      } as unknown as DebugSession;
    };
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    let confirmations = 0;
    ctx.ui.confirm = async () => {
      confirmations += 1;
      return true;
    };
    const noGate = await tool.execute("id", { action: "terminate", acknowledge_detach: true }, undefined, undefined, ctx);
    expect(noGate.isError).toBe(true);
    expect(confirmations).toBe(0);
    expect(acknowledgements).toEqual([]);
    expect(service).toBeDefined();

    setExternalResidue("external-1");
    const approved = await tool.execute("id", { action: "terminate", acknowledge_detach: true }, undefined, undefined, ctx);
    expect(approved.isError).toBeUndefined();
    expect(confirmations).toBe(1);
    expect(acknowledgements).toEqual([true]);
    expect(service?.residueDiagnostic()).toBeUndefined();

    setExternalResidue("external-2");
    ctx.ui.confirm = async () => {
      confirmations += 1;
      return false;
    };
    const declined = await tool.execute("id", { action: "terminate", acknowledge_detach: true }, undefined, undefined, ctx);
    expect(declined.isError).toBe(true);
    expect(confirmations).toBe(2);
    expect(acknowledgements).toEqual([true]);
    expect(service?.residueDiagnostic()).toContain("disconnect failed");

    ctx.hasUI = false;
    const headless = await tool.execute("id", { action: "terminate", acknowledge_detach: true }, undefined, undefined, ctx);
    expect(headless.isError).toBe(true);
    expect(confirmations).toBe(2);
    expect(acknowledgements).toEqual([true]);

    ctx.hasUI = true;
    setExternalResidue("external-3");
    ctx.ui.confirm = async () => {
      confirmations += 1;
      setExternalResidue("external-4");
      return true;
    };
    const raced = await tool.execute("id", { action: "terminate", acknowledge_detach: true }, undefined, undefined, ctx);
    expect(raced.isError).toBe(true);
    expect(confirmations).toBe(3);
    expect(acknowledgements).toEqual([true]);
    expect(service?.pendingExternalDetach?.sessionId).toBe("external-4");
  });

  it("requires confirmation for evaluate and honors revocation", async () => {
    const { pi, tool, root, commands } = await harness({
      adapters: { python: { command: [process.execPath, fixturePath] } },
    });
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    await tool.execute(
      "id",
      { action: "launch", adapter: "python", program: join(root, "main.py"), args: [] },
      undefined,
      undefined,
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const threads = await tool.execute("id", { action: "threads" }, undefined, undefined, ctx);
    expect(threads.isError).toBeUndefined();
    const stack = await tool.execute("id", { action: "stack_trace", thread: 1 }, undefined, undefined, ctx);
    const handle = /\[([0-9a-f-]+)\]/.exec(stack.content[0]?.text ?? "")?.[1];
    expect(handle).toBeDefined();
    const evaluated = await tool.execute(
      "id",
      { action: "evaluate", handle, expression: "x + 1" },
      undefined,
      undefined,
      ctx,
    );
    expect(evaluated.isError).toBeUndefined();
    expect(evaluated.content[0]?.text).toContain("42");

    const scopeBack = new Promise<void>((resolve) => {
      const off = pi.events.on("pi-dap:policy:v1:changed", () => {
        off();
        resolve();
      });
    });
    reconcile(pi.events, "scope-2", false);
    await Promise.race([scopeBack, new Promise((resolve) => setTimeout(resolve, 100))]);
    const afterRevoke = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    expect(afterRevoke.isError).toBe(true);
  });

  it("keeps config-sourced intent out of the legacy host handshake", async () => {
    const { pi, tool, root } = await harness({ enabled: true }, false);
    host(pi.events, "scope-1");
    await pi.fire("session_start", { type: "session_start", reason: "new" }, context(root));
    reconcile(pi.events, "scope-1");
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
  });

  it("keeps the explicit SDK path working with a legacy host", async () => {
    const { pi, tool, root } = await harness({ enabled: false }, true);
    host(pi.events, "scope-1");
    await pi.fire("session_start", { type: "session_start", reason: "new" }, context(root));
    reconcile(pi.events, "scope-1");
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
  });

  it("returns only one successful session for concurrent first launches", async () => {
    const { pi, tool, root } = await harness({
      adapters: { python: { command: [process.execPath, fixturePath] } },
    });
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await pi.commands.get("dap")!("on", ctx);
    const launch = () =>
      tool.execute(
        "id",
        { action: "launch", adapter: "python", program: join(root, "main.py"), args: [] },
        undefined,
        undefined,
        ctx,
      );
    const [first, second] = await Promise.all([launch(), launch()]);
    const failures = [first, second].filter((result) => result.isError === true);
    expect(failures).toHaveLength(1);
    expect(failures[0]?.content[0]?.text).toContain("E_BUSY");
    await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
  });

  it("keeps an explicit off disabled during a legacy host reconcile", async () => {
    const { pi, tool, root } = await harness(undefined, true);
    host(pi.events, "scope-1");
    await pi.fire("session_start", { type: "session_start", reason: "new" }, context(root));
    const ctx = context(root);
    await pi.commands.get("dap")!("off", ctx);
    reconcile(pi.events, "scope-1");
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
  });

  it("binds a rotated scope while suppressed so an explicit on can recover", async () => {
    const { pi, tool, root } = await harness({ enabled: true }, false);
    const ctx = context(root);
    const host = rotatingHost(pi.events, 1);
    host.emit("scope-1");
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
    await pi.commands.get("dap")!("off", ctx);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
    host.emit("scope-2");
    await pi.commands.get("dap")!("on", ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
    expect(host.changed.at(-1)).toBe("scope-2");
  });

  it("enables from user config when the host reconciles first and a new session needs it", async () => {
    const { pi, tool, root } = await harness(
      { enabled: true, adapters: { python: { command: [process.execPath, fixturePath] } } },
      false,
    );
    const ctx = context(root);
    serialHost(pi.events, "scope-1", 1);
    emitSerial(pi.events, "scope-1", 1);
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
  });

  it("enables from user config when the extension starts the session first", async () => {
    const { pi, tool, root } = await harness(
      { enabled: true, adapters: { python: { command: [process.execPath, fixturePath] } } },
      false,
    );
    const ctx = context(root);
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
    serialHost(pi.events, "scope-1", 1);
    expect(emitSerial(pi.events, "scope-1", 1)).toEqual([true]);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
  });

  it("stays hidden from user config when the host is not eligible", async () => {
    const { pi, tool, root } = await harness({ enabled: true }, false);
    const ctx = context(root);
    serialHost(pi.events, "scope-1", 1, false);
    emitSerial(pi.events, "scope-1", 1, false);
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
  });

  it("does not enable from user config without a host", async () => {
    const { pi, tool, root } = await harness({ enabled: true }, false);
    const ctx = context(root);
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
    const result = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    expect(result.isError).toBe(true);
  });

  it("rejects a stale serial after a new session starts", async () => {
    const { pi, tool, root } = await harness({ enabled: true }, false);
    const ctx = context(root);
    serialHost(pi.events, "scope-1", 1);
    emitSerial(pi.events, "scope-1", 1);
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
    expect(emitSerial(pi.events, "scope-1", 1)).toEqual([false]);
    expect(tool.prepareLoadout?.({} as never)).toEqual({ hiddenDeclarations: ["debug"] });
  });

  it("does not construct a service during automatic activation", async () => {
    const created: unknown[] = [];
    const { pi, tool, root } = await harness(
      { enabled: true, adapters: { python: { command: [process.execPath, fixturePath] } } },
      false,
      (options) => {
        created.push(options);
        return undefined as never;
      },
    );
    const ctx = context(root);
    serialHost(pi.events, "scope-1", 1);
    emitSerial(pi.events, "scope-1", 1);
    await pi.fire("session_start", { type: "session_start", reason: "new" }, ctx);
    expect(tool.prepareLoadout?.({} as never)).toBeUndefined();
    expect(created).toEqual([]);
    const status = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
    expect(status.isError).toBeUndefined();
    expect(created).toHaveLength(1);
  });

  it("cancels queries without terminating the debug session", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "pi-dap-bridge-log-"));
    const log = join(logDir, "requests.log");
    const { pi, tool, root, commands } = await harness({
      adapters: {
        python: {
          command: [process.execPath, fixturePath, "--mode=slow-query"],
          env: { PI_FAKE_REQUEST_LOG: log },
        },
      },
    });
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    try {
      const launched = await tool.execute(
        "id",
        { action: "launch", adapter: "python", program: join(root, "main.py") },
        undefined,
        undefined,
        ctx,
      );
      expect(launched.isError).toBeUndefined();
      await waitForToolState(tool, ctx, "stopped");
      const stack = await tool.execute("id", { action: "stack_trace", thread: 1 }, undefined, undefined, ctx);
      const handle = /\[([0-9a-f-]+)\]/.exec(stack.content[0]?.text ?? "")?.[1];
      expect(handle).toBeDefined();

      const beforeEvaluate = (await logCommands(log)).filter((entry) => entry === "evaluate").length;
      const evaluateController = new AbortController();
      const evaluating = tool.execute(
        "id",
        { action: "evaluate", handle, expression: "x + 1" },
        evaluateController.signal,
        undefined,
        ctx,
      );
      await waitForLogCommand(log, "evaluate", beforeEvaluate + 1);
      evaluateController.abort();
      const cancelledEvaluate = await evaluating;
      expect(cancelledEvaluate.isError).toBe(true);
      expect(cancelledEvaluate.content[0]?.text).toContain("status: cancelled");
      const afterEvaluate = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
      expect(afterEvaluate.isError).toBeUndefined();
      expect(afterEvaluate.content[0]?.text).toContain("state: stopped");

      const beforeStack = (await logCommands(log)).filter((entry) => entry === "stackTrace").length;
      const stackController = new AbortController();
      const stacking = tool.execute(
        "id",
        { action: "stack_trace", thread: 1 },
        stackController.signal,
        undefined,
        ctx,
      );
      await waitForLogCommand(log, "stackTrace", beforeStack + 1);
      stackController.abort();
      const cancelledStack = await stacking;
      expect(cancelledStack.isError).toBe(true);
      expect(cancelledStack.content[0]?.text).toContain("status: cancelled");
      const afterStack = await tool.execute("id", { action: "status" }, undefined, undefined, ctx);
      expect(afterStack.isError).toBeUndefined();
      expect(afterStack.content[0]?.text).toContain("state: stopped");
      const stackAgain = await tool.execute("id", { action: "stack_trace", thread: 1 }, undefined, undefined, ctx);
      expect(stackAgain.isError).toBeUndefined();

      const terminated = await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      expect(terminated.content[0]?.text).toContain("adapter: released");
    } finally {
      await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      await rm(logDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("cancels a launch during handshake and leaves no active session", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "pi-dap-bridge-log-"));
    const log = join(logDir, "requests.log");
    let service: DebugService | undefined;
    const { pi, tool, root, commands } = await harness(
      {
        adapters: {
          python: {
            command: [process.execPath, fixturePath, "--mode=slow-initialize"],
            env: { PI_FAKE_REQUEST_LOG: log },
          },
        },
      },
      true,
      (options) => {
        service = new DebugService(options);
        return service;
      },
    );
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    try {
      const controller = new AbortController();
      const launching = tool.execute(
        "id",
        { action: "launch", adapter: "python", program: join(root, "main.py") },
        controller.signal,
        undefined,
        ctx,
      );
      await waitForLogCommand(log, "initialize");
      controller.abort();
      const result = await launching;
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("status: cancelled");
      expect(service?.session).toBeUndefined();
      expect(service?.residueDiagnostic()).toBeUndefined();
    } finally {
      await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      await rm(logDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("does not grant evaluate authorization across debug generations", async () => {
    const { pi, tool, root, commands } = await harness({
      adapters: { python: { command: [process.execPath, fixturePath] } },
    });
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    const firstConfirm = Promise.withResolvers<void>();
    const firstAnswer = Promise.withResolvers<boolean>();
    let confirmCalls = 0;
    ctx.ui.confirm = async () => {
      confirmCalls += 1;
      if (confirmCalls === 1) {
        firstConfirm.resolve();
        return firstAnswer.promise;
      }
      return false;
    };
    await commands.get("dap")!("on", ctx);
    try {
      const launch = () =>
        tool.execute(
          "id",
          { action: "launch", adapter: "python", program: join(root, "main.py"), args: [] },
          undefined,
          undefined,
          ctx,
        );
      const firstLaunch = await launch();
      expect(firstLaunch.isError).toBeUndefined();
      await waitForToolState(tool, ctx, "stopped");
      const oldEvaluate = tool.execute("id", { action: "evaluate", expression: "x + 1" }, undefined, undefined, ctx);
      await firstConfirm.promise;
      const terminated = await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      expect(terminated.isError).toBeUndefined();
      const secondLaunch = await launch();
      expect(secondLaunch.isError).toBeUndefined();
      await waitForToolState(tool, ctx, "stopped");
      firstAnswer.resolve(true);
      const late = await oldEvaluate;
      expect(late.isError).toBe(true);
      expect(late.content[0]?.text).toContain("E_AUTH_REQUIRED");
      const next = await tool.execute("id", { action: "evaluate", expression: "y" }, undefined, undefined, ctx);
      expect(next.isError).toBe(true);
      expect(next.content[0]?.text).toContain("E_AUTH_REQUIRED");
      expect(confirmCalls).toBe(2);
    } finally {
      firstAnswer.resolve(false);
      await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("creates a fresh service after clearing residue from a disposed service", async () => {
    let created = 0;
    let failCleanup = true;
    const { pi, tool, root, commands } = await harness(
      { adapters: { python: { command: [process.execPath, fixturePath] } } },
      true,
      (options) => {
        created += 1;
        return new DebugService({
          ...options,
          createSession: (sessionOptions) => {
            const session = new DebugSession(sessionOptions);
            const real = session.requestCleanup.bind(session);
            session.requestCleanup = async (reason) => {
              const result = await real(reason);
              if (failCleanup) {
                failCleanup = false;
                return { ...result, adapter: "failed", residual: ["injected cleanup failure"] };
              }
              return result;
            };
            return session;
          },
        });
      },
    );
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    await commands.get("dap")!("on", ctx);
    try {
      const launch = () =>
        tool.execute(
          "id",
          { action: "launch", adapter: "python", program: join(root, "main.py"), args: [] },
          undefined,
          undefined,
          ctx,
        );
      expect((await launch()).isError).toBeUndefined();
      await commands.get("dap")!("off", ctx);
      expect(created).toBe(1);
      await commands.get("dap")!("on", ctx);
      const retried = await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      expect(retried.isError).toBeUndefined();
      const relaunched = await launch();
      expect(relaunched.isError).toBeUndefined();
      expect(relaunched.content[0]?.text).toContain("launch — status: ok");
      expect(created).toBe(2);
    } finally {
      await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("rejects a late attach confirmation after /dap off", async () => {
    const identity = await readProcessIdentity(process.pid);
    expect(identity).toBeDefined();
    const confirmCalled = Promise.withResolvers<void>();
    let confirmResolve: ((value: boolean) => void) | undefined;
    let service: DebugService | undefined;
    const { pi, tool, root, commands } = await harness(
      {
        adapters: { python: { command: [process.execPath, fixturePath] } },
        profiles: {
          target: {
            request: "attach",
            adapter: "python",
            host: "127.0.0.1",
            port: 5678,
            listen: true,
            targetIdentity: identity!,
            connectionRef: "ref",
          },
        },
      },
      true,
      (options) => {
        service = new DebugService(options);
        return service;
      },
    );
    host(pi.events, "scope-1");
    reconcile(pi.events, "scope-1");
    const ctx = context(root);
    ctx.ui.confirm = async () => {
      confirmCalled.resolve();
      return new Promise<boolean>((resolve) => {
        confirmResolve = resolve;
      });
    };
    await commands.get("dap")!("on", ctx);
    try {
      const pending = tool.execute("id", { action: "attach", profile: "target" }, undefined, undefined, ctx);
      await confirmCalled.promise;
      await commands.get("dap")!("off", ctx);
      confirmResolve?.(true);
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(service?.session).toBeUndefined();
      expect(service?.isDisposed).toBe(true);
    } finally {
      confirmResolve?.(false);
      await tool.execute("id", { action: "terminate" }, undefined, undefined, ctx);
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
