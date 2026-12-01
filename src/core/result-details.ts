import type { DebugActionName } from "./actions.js";
import type {
  BreakpointInfo,
  DebugResult,
  DebugStatus,
  EvaluateInfo,
  ScopeInfo,
  SessionSnapshot,
  StackFrameInfo,
  State,
  ThreadInfo,
  VariableInfo,
} from "./types.js";

export const DETAILS_VERSION = 1 as const;
export const DETAILS_MAX_BYTES = 12 * 1024;
export const DETAILS_MAX_RECORDS = 100;
export const DETAILS_MAX_MESSAGE_BYTES = 1024;

export type DebugSnapshot =
  | {
      kind: "session";
      adapter: string;
      state: State;
      programLabel?: string;
      stopReason?: string;
      location?: { path: string; line: number; column?: number };
    }
  | { kind: "breakpoints"; breakpoints: BreakpointRecord[] }
  | { kind: "threads"; threads: ThreadRecord[] }
  | { kind: "stack"; frames: FrameRecord[] }
  | { kind: "scopes"; scopes: ScopeRecord[] }
  | { kind: "variables"; variables: VariableRecord[] }
  | { kind: "output"; lines: string[]; lost: boolean; truncated: boolean }
  | { kind: "message"; message: string; tone?: "muted" | "warning" | "error" };

export interface BreakpointRecord {
  path: string;
  requestedLine: number;
  actualLine?: number;
  verified: boolean;
  message?: string;
}

export interface ThreadRecord {
  id: number;
  name: string;
  state: "stopped" | "running" | "unknown";
}

export interface FrameRecord {
  name: string;
  path?: string;
  line?: number;
  column?: number;
}

export interface ScopeRecord {
  name: string;
  expensive: boolean;
}

export interface VariableRecord {
  name: string;
  type?: string;
  valuePreview: string;
  hasChildren: boolean;
}

export interface DetailsV1 {
  kind: "pi-dap";
  version: 1;
  action: DebugActionName;
  status: DebugStatus;
  elapsedMs?: number;
  ui?: "auto" | "text";
  snapshot: DebugSnapshot;
  truncation?: { truncated: boolean; shown?: number; total?: number; unknownTotal?: boolean };
}

export function buildPendingDetails(action: DebugActionName): DetailsV1 {
  return {
    kind: "pi-dap",
    version: DETAILS_VERSION,
    action,
    status: "pending",
    snapshot: { kind: "message", message: "debug operation in progress", tone: "muted" },
  };
}

/** 从有界业务结果构造纯 JSON 快照；不含句柄、原始协议对象或完整响应。 */
export function buildDetails(
  action: DebugActionName,
  result: DebugResult<unknown>,
  elapsedMs: number | undefined,
  ui?: "auto" | "text",
): DetailsV1 | undefined {
  if (ui === "text") return undefined;
  const snapshot = snapshotFor(action, result);
  if (snapshot === undefined) return undefined;
  const details: DetailsV1 = {
    kind: "pi-dap",
    version: DETAILS_VERSION,
    action,
    status: result.status,
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
    ...(ui === undefined ? {} : { ui }),
    snapshot,
  };
  const bounded = enforceBudget(details);
  return bounded;
}

function snapshotFor(action: DebugActionName, result: DebugResult<unknown>): DebugSnapshot | undefined {
  if (result.status === "denied" || result.status === "unavailable" || result.status === "unsupported") {
    return {
      kind: "message",
      message: clipMessage((result.warnings ?? []).join("; ") || result.code || "operation unavailable"),
      tone: result.status === "denied" ? "error" : "warning",
    };
  }
  if (result.status === "error" || result.status === "timeout" || result.status === "cancelled" || result.status === "stale") {
    return {
      kind: "message",
      message: clipMessage((result.warnings ?? []).join("; ") || result.code || "operation failed"),
      tone: "error",
    };
  }
  switch (action) {
    case "launch":
    case "attach":
    case "status": {
      const snapshot = result.data as SessionSnapshot | undefined;
      if (snapshot === undefined) return { kind: "message", message: "no session state" };
      return {
        kind: "session",
        adapter: snapshot.adapter,
        state: snapshot.state,
        ...(snapshot.program === undefined ? {} : { programLabel: baseName(snapshot.program) }),
        ...(snapshot.stopReason === undefined ? {} : { stopReason: snapshot.stopReason }),
        ...(snapshot.location === undefined ? {} : { location: snapshot.location }),
      };
    }
    case "set_breakpoint":
    case "remove_breakpoint":
    case "sync_breakpoints": {
      const data = result.data;
      const breakpoints = (Array.isArray(data) ? data : data === undefined ? [] : [data]) as BreakpointInfo[];
      return { kind: "breakpoints", breakpoints: breakpoints.slice(0, DETAILS_MAX_RECORDS).map(toBreakpoint) };
    }
    case "threads":
      return {
        kind: "threads",
        threads: ((result.data as ThreadInfo[] | undefined) ?? []).slice(0, DETAILS_MAX_RECORDS).map((thread) => ({
          id: thread.id,
          name: thread.name,
          state: thread.stopped,
        })),
      };
    case "stack_trace":
      return {
        kind: "stack",
        frames: ((result.data as StackFrameInfo[] | undefined) ?? []).slice(0, DETAILS_MAX_RECORDS).map((frame) => ({
          name: frame.name,
          ...(frame.location === undefined
            ? {}
            : { path: frame.location.path, line: frame.location.line, ...(frame.location.column === undefined ? {} : { column: frame.location.column }) }),
        })),
      };
    case "scopes": {
      const scopes = (result.data as ScopeInfo[] | undefined) ?? [];
      return { kind: "scopes", scopes: scopes.slice(0, DETAILS_MAX_RECORDS).map((scope) => ({ name: scope.name, expensive: scope.expensive })) };
    }
    case "variables": {
      const variables = (result.data as VariableInfo[] | undefined) ?? [];
      return {
        kind: "variables",
        variables: variables.slice(0, DETAILS_MAX_RECORDS).map((variable) => ({
          name: variable.name,
          ...(variable.type === undefined ? {} : { type: clipMessage(variable.type) }),
          valuePreview: clipMessage(variable.value),
          hasChildren: variable.hasChildren,
        })),
      };
    }
    case "output": {
      const data = result.data as { text?: string; lost?: boolean; truncated?: boolean } | undefined;
      const lines = (data?.text ?? "").split("\n").slice(0, DETAILS_MAX_RECORDS);
      return { kind: "output", lines, lost: data?.lost === true, truncated: data?.truncated === true };
    }
    case "continue":
    case "pause":
    case "step_in":
    case "step_over":
    case "step_out": {
      const data = result.data as { location?: { path: string; line: number; column?: number } } | undefined;
      return {
        kind: "message",
        message: clipMessage(
          data?.location === undefined
            ? `${action} → ${result.state}`
            : `${action} stopped at ${baseName(data.location.path)}:${data.location.line}`,
        ),
        tone: result.state === "unknown" ? "warning" : "muted",
      };
    }
    case "evaluate": {
      const data = result.data as EvaluateInfo | undefined;
      return {
        kind: "message",
        message: clipMessage(data === undefined ? "no result" : `${data.type === undefined ? "" : `${data.type} `}${data.expressionResult}`),
      };
    }
    case "terminate": {
      const data = result.data as { residual?: string[] } | undefined;
      return {
        kind: "message",
        message: clipMessage(
          data?.residual !== undefined && data.residual.length > 0
            ? `cleanup incomplete: ${data.residual.join("; ")}`
            : "session terminated",
        ),
        tone: result.status === "ok" ? "muted" : "warning",
      };
    }
    default:
      return undefined;
  }
}

function toBreakpoint(info: BreakpointInfo): BreakpointRecord {
  return {
    path: info.path,
    requestedLine: info.requestedLine,
    ...(info.actualLine === undefined ? {} : { actualLine: info.actualLine }),
    verified: info.verified,
    ...(info.message === undefined ? {} : { message: clipMessage(info.message) }),
  };
}

function enforceBudget(details: DetailsV1): DetailsV1 {
  if (serializedBytes(details) <= DETAILS_MAX_BYTES) return details;
  const snapshot = details.snapshot;
  const trimmed: DebugSnapshot =
    snapshot.kind === "breakpoints"
      ? { ...snapshot, breakpoints: snapshot.breakpoints.slice(0, 20) }
      : snapshot.kind === "threads"
        ? { ...snapshot, threads: snapshot.threads.slice(0, 20) }
        : snapshot.kind === "stack"
          ? { ...snapshot, frames: snapshot.frames.slice(0, 20) }
          : snapshot.kind === "variables"
            ? { ...snapshot, variables: snapshot.variables.slice(0, 20) }
            : snapshot.kind === "output"
              ? { ...snapshot, lines: snapshot.lines.slice(0, 20) }
              : { kind: "message", message: clipMessage("snapshot exceeded the display budget"), tone: "warning" };
  const total = recordCount(snapshot);
  const bounded: DetailsV1 = {
    ...details,
    snapshot: trimmed,
    truncation: { truncated: true, ...(total === undefined ? { unknownTotal: true } : { total }) },
  };
  if (serializedBytes(bounded) <= DETAILS_MAX_BYTES) return bounded;
  return {
    ...bounded,
    snapshot: { kind: "message", message: clipMessage("snapshot exceeded the display budget"), tone: "warning" },
    truncation: { truncated: true, unknownTotal: true },
  };
}

function recordCount(snapshot: DebugSnapshot): number | undefined {
  switch (snapshot.kind) {
    case "breakpoints":
      return snapshot.breakpoints.length;
    case "threads":
      return snapshot.threads.length;
    case "stack":
      return snapshot.frames.length;
    case "variables":
      return snapshot.variables.length;
    case "output":
      return snapshot.lines.length;
    default:
      return undefined;
  }
}

function serializedBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function clipMessage(message: string): string {
  const characters = Array.from(message);
  if (characters.length <= DETAILS_MAX_MESSAGE_BYTES) return message;
  return `${characters.slice(0, DETAILS_MAX_MESSAGE_BYTES).join("")}…`;
}

function baseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const index = normalized.lastIndexOf("/");
  return index === -1 ? normalized : normalized.slice(index + 1);
}
