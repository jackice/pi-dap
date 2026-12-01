import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildDetails, DETAILS_MAX_BYTES } from "../../src/core/result-details.js";
import { toDebugViewModel } from "../../src/ui/adapter.js";
import { createDebugRenderers } from "../../src/pi/renderer.js";
import type { DebugResult, SessionSnapshot } from "../../src/core/types.js";
import type { Theme } from "@earendil-works/pi-coding-agent";

// 渲染器只读取 fg/bold；测试用最小主题替代完整 Theme。
const theme = { fg: (_tone: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const snapshot: SessionSnapshot = {
  adapter: "python",
  sessionId: "s1",
  generation: 1,
  state: "stopped",
  program: "/work/app.py",
  stopReason: "breakpoint",
  location: { path: "/work/app.py", line: 3 },
  threads: [{ id: 1, name: "main", stopped: "stopped" }],
  capabilities: ["supportsConfigurationDoneRequest"],
};

describe("details V1", () => {
  it("builds a session snapshot without handles", () => {
    const result: DebugResult<SessionSnapshot> = { status: "ok", state: "stopped", data: snapshot };
    const details = buildDetails("launch", result, 12, "auto");
    expect(details).toMatchObject({ kind: "pi-dap", version: 1, action: "launch", status: "ok" });
    expect(details?.snapshot).toMatchObject({ kind: "session", adapter: "python", programLabel: "app.py" });
    expect(JSON.stringify(details)).not.toContain("handle");
  });

  it("builds variables and breakpoints with bounded records", () => {
    const variables = buildDetails(
      "variables",
      {
        status: "ok",
        state: "stopped",
        data: Array.from({ length: 30 }, (_, index) => ({
          name: `v${index}`,
          value: "x".repeat(400),
          hasChildren: false,
          handle: "secret",
        })),
      },
      3,
      "auto",
    );
    expect(variables?.snapshot.kind).toBe("variables");
    const text = JSON.stringify(variables);
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(DETAILS_MAX_BYTES + 512);
    expect(text).not.toContain("secret");
    expect((variables?.snapshot as { variables: unknown[] } | undefined)?.variables.length).toBeLessThanOrEqual(20);
  });

  it("renders denied results as message snapshots and respects text mode", () => {
    const denied = buildDetails("attach", { status: "denied", state: "terminated", code: "E_AUTH_REQUIRED", warnings: ["此调试操作需要用户授权"] }, undefined, "auto");
    expect(denied?.snapshot).toMatchObject({ kind: "message", tone: "error" });
    expect(buildDetails("attach", { status: "denied", state: "terminated", code: "E_AUTH_REQUIRED" }, undefined, "text")).toBeUndefined();
  });

  it("maps details to a validated view model and rejects malformed data", () => {
    const details = buildDetails("threads", {
      status: "ok",
      state: "stopped",
      data: [{ id: 1, name: "main", stopped: "stopped" }],
    }, 1, "auto");
    const model = toDebugViewModel(details);
    expect(model).toMatchObject({ kind: "threads", threads: [{ id: 1, state: "stopped" }] });
    expect(toDebugViewModel({ kind: "pi-dap", version: 2 })).toBeUndefined();
    expect(toDebugViewModel({ kind: "pi-dap", version: 1, action: "threads", status: "ok", snapshot: { kind: "threads", threads: [{ id: "x" }] } })).toEqual(
      expect.objectContaining({ kind: "threads", threads: [] }),
    );
  });
});

describe("debug renderer", () => {
  const result = {
    content: [{ type: "text" as const, text: "launch — status: ok\nsession: s1" }],
    details: buildDetails("launch", { status: "ok", state: "stopped", data: snapshot }, 5, "auto"),
  };

  it("falls back to sanitized plain text without pi-ui", () => {
    const renderers = createDebugRenderers(() => undefined);
    const component = renderers.renderResult(result, { expanded: false, isPartial: false }, theme, { state: {} });
    const lines = component.render(40);
    expect(lines.join("\n")).toContain("status: ok");
    expect(lines.every((line) => line.length <= 40)).toBe(true);
    const hostile = renderers.renderResult(
      { content: [{ type: "text", text: "\u001b[31mred\u001b[0m\u001b]0;title\u0007" }], details: undefined },
      { expanded: false, isPartial: false },
      theme,
      { state: {} },
    );
    expect(hostile.render(80).join("")).not.toContain("\u001b");
  });

  it("renders the real pi-ui DebugView when available", () => {
    const debugModule = join(process.cwd(), "..", "pi-ui", "dist", "views", "debug.js");
    if (!existsSync(debugModule)) {
      expect(true).toBe(true);
      return;
    }
    const require = createRequire(import.meta.url);
    const modules = require(debugModule) as { DebugView: unknown; DEBUG_VIEW_API_VERSION: number };
    const renderers = createDebugRenderers(() => modules as never);
    const state: Record<symbol, unknown> = {};
    for (const width of [0, 1, 2, 20, 40, 80, 120]) {
      const component = renderers.renderResult(result, { expanded: false, isPartial: false }, theme, { state });
      const lines = component.render(width);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(width);
    }
  });
});
