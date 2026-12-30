import { createRequire } from "node:module";
import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { boundText } from "../core/result.js";
import { toDebugViewModel, type DebugViewModelLike } from "../ui/adapter.js";

const require = createRequire(import.meta.url);
const STATE_KEY = Symbol.for("pi-dap.renderer.view");

export interface Renderable {
  render(width: number): readonly string[];
  invalidate(): void;
}

interface RenderContext {
  state: unknown;
}

interface RichView extends Renderable {
  setProps(props: { model: DebugViewModelLike; expanded: boolean }): void;
  setTheme(theme: unknown): void;
  invalidate(): void;
}

interface PiUiModules {
  DebugView: new (theme: unknown, props: { model: DebugViewModelLike; expanded: boolean }) => RichView;
}

interface CachedView {
  details: unknown;
  expanded: boolean;
  theme: unknown;
  view: RichView;
}

let modules: PiUiModules | null | undefined;

export function loadDebugModules(): PiUiModules | undefined {
  if (modules !== undefined) return modules ?? undefined;
  try {
    const views: unknown = require("@jackice/pi-ui/views/debug");
    if (!hasDebugView(views)) {
      modules = null;
      return undefined;
    }
    modules = { DebugView: views.DebugView };
    return modules;
  } catch {
    modules = null;
    return undefined;
  }
}

function hasDebugView(value: unknown): value is PiUiModules {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return record.DEBUG_VIEW_API_VERSION === 1 && typeof record.DebugView === "function";
}

interface DebugCallArgs {
  action: string;
  profile?: string;
  adapter?: string;
  file?: string;
  line?: number;
  expression?: string;
}

export interface DebugRenderers {
  renderCall: (args: DebugCallArgs, theme: Theme, context: RenderContext) => Renderable;
  renderResult: (
    result: AgentToolResult<unknown>,
    options: ToolRenderResultOptions,
    theme: Theme,
    context: RenderContext,
  ) => Renderable;
}

/** 允许测试注入 pi-ui 模块加载器；生产路径默认走可选依赖。 */
export function createDebugRenderers(loader: () => PiUiModules | undefined = loadDebugModules): DebugRenderers {
  return {
    renderCall: renderDebugCall,
    renderResult: (result, options, theme, context) => renderDebugResultWith(loader, result, options, theme, context),
  };
}

export const defaultDebugRenderers = createDebugRenderers();

export function renderDebugCall(args: DebugCallArgs, _theme: Theme, _context: RenderContext): Renderable {
  const parts = [`debug ${args.action}`];
  if (args.profile !== undefined) parts.push(`profile ${args.profile}`);
  else if (args.adapter !== undefined) parts.push(args.adapter);
  if (args.file !== undefined) parts.push(`${args.file}:${args.line ?? "?"}`);
  if (args.expression !== undefined) parts.push(args.expression);
  const text = boundText(parts.join(" · "), 512).text;
  return new PlainText([`● ${text}`]);
}

export function renderDebugResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
): Renderable {
  return renderDebugResultWith(loadDebugModules, result, options, theme, context);
}

function renderDebugResultWith(
  loader: () => PiUiModules | undefined,
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
): Renderable {
  const details = result.details;
  const model = toDebugViewModel(details);
  if (model !== undefined) {
    const modulesValue = loader();
    if (modulesValue !== undefined) {
      try {
        const view = viewFor(context, modulesValue, details, options.expanded, theme, model);
        return view;
      } catch {
        // UI 渲染失败回退到文本，不影响业务结果。
      }
    }
  }
  return new PlainText(fallbackLines(result, options.expanded));
}

function viewFor(
  context: RenderContext,
  modulesValue: PiUiModules,
  details: unknown,
  expanded: boolean,
  theme: unknown,
  model: DebugViewModelLike,
): RichView {
  const cache = readCache(context.state, modulesValue);
  if (cache !== undefined && cache.details === details && cache.expanded === expanded && cache.theme === theme) {
    cache.view.setProps({ model, expanded });
    return cache.view;
  }
  const view = cache?.view ?? new modulesValue.DebugView(theme, { model, expanded });
  view.setProps({ model, expanded });
  view.setTheme(theme);
  writeCache(context.state, { details, expanded, theme, view }, modulesValue);
  return view;
}

function readCache(state: unknown, modulesValue: PiUiModules): CachedView | undefined {
  if (typeof state !== "object" || state === null) return undefined;
  const record = state as Record<symbol, unknown>;
  const cache = record[STATE_KEY];
  if (typeof cache !== "object" || cache === null) return undefined;
  const entry = cache as { modules: PiUiModules; value: CachedView };
  return entry.modules === modulesValue ? entry.value : undefined;
}

function writeCache(state: unknown, value: CachedView, modulesValue: PiUiModules): void {
  if (typeof state !== "object" || state === null) return;
  (state as Record<symbol, unknown>)[STATE_KEY] = { modules: modulesValue, value };
}

function fallbackLines(result: AgentToolResult<unknown>, expanded: boolean): string[] {
  const text = result.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .filter((part) => part.length > 0)
    .join("\n");
  const bounded = boundText(text, 12 * 1024);
  const lines = sanitize(bounded.text).split("\n");
  const limit = expanded ? 200 : 12;
  if (lines.length <= limit) return lines;
  return [...lines.slice(0, limit), `… ${lines.length - limit} more lines`];
}

function sanitize(text: string): string {
  // 清理终端控制序列需要匹配控制字符。
  return text
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b[P^_][^\u001b]*\u001b\\/g, "")
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

class PlainText implements Renderable {
  private readonly lines: string[];

  constructor(lines: string[]) {
    this.lines = lines;
  }

  render(width: number): readonly string[] {
    if (width <= 0) return [];
    return this.lines.map((line) => {
      const chars = Array.from(line);
      return chars.length <= width ? line : `${chars.slice(0, Math.max(0, width - 1)).join("")}…`;
    });
  }

  invalidate(): void {
    // 纯文本无缓存。
  }
}
