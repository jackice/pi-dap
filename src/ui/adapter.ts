import type { DetailsV1, DebugSnapshot } from "../core/result-details.js";
import { isRecord } from "../core/guards.js";

export type DebugToolStatusLike = "pending" | "streaming" | "running" | "success" | "error" | "unknown";

export interface DebugLocationLike {
  path: string;
  line: number;
  column?: number;
}

export interface DebugTruncationLike {
  truncated: boolean;
  shown?: number;
  total?: number;
  unknownTotal?: boolean;
}

interface ViewBase {
  title: string;
  action: string;
  toolStatus: DebugToolStatusLike;
  adapterLabel?: string;
  sessionLabel?: string;
  sessionState?: string;
  elapsedMs?: number;
  notice?: string;
  truncation?: DebugTruncationLike;
}

export type DebugViewModelLike =
  | (ViewBase & {
      kind: "session";
      session: {
        kind: "session";
        programLabel?: string;
        stopReason?: string;
        location?: DebugLocationLike;
        adapterLabel?: string;
        sessionState?: string;
      };
    })
  | (ViewBase & {
      kind: "breakpoints";
      breakpoints: ReadonlyArray<{
        path: string;
        requestedLine: number;
        actualLine?: number;
        verified: boolean;
        message?: string;
      }>;
    })
  | (ViewBase & {
      kind: "threads";
      threads: ReadonlyArray<{ id: number; name: string; state: "stopped" | "running" | "unknown" }>;
    })
  | (ViewBase & {
      kind: "stack";
      frames: ReadonlyArray<{ name: string; location?: DebugLocationLike; current?: boolean }>;
    })
  | (ViewBase & { kind: "scopes"; scopes: ReadonlyArray<{ name: string; expensive: boolean }> })
  | (ViewBase & {
      kind: "variables";
      variables: ReadonlyArray<{ name: string; type?: string; valuePreview: string; hasChildren: boolean }>;
    })
  | (ViewBase & { kind: "output"; output: { lines: readonly string[]; lost: boolean; truncated: boolean } })
  | (ViewBase & { kind: "message"; messageView: { message: string; tone?: "muted" | "warning" | "error" } });

/** 校验 details 并转换为 pi-ui DebugView 的结构化 ViewModel。 */
export function toDebugViewModel(details: unknown): DebugViewModelLike | undefined {
  if (!isRecord(details)) return undefined;
  if (details.kind !== "pi-dap" || details.version !== 1) return undefined;
  if (typeof details.action !== "string" || typeof details.status !== "string") return undefined;
  const snapshot = details.snapshot;
  if (!isRecord(snapshot) || typeof snapshot.kind !== "string") return undefined;
  const base: ViewBase = {
    title: `debug ${details.action}`,
    action: details.action,
    toolStatus: toToolStatus(details.status),
  };
  if (typeof details.elapsedMs === "number") base.elapsedMs = details.elapsedMs;
  const notice = noticeFor(details.status);
  if (notice !== undefined) base.notice = notice;
  if (isRecord(details.truncation) && details.truncation.truncated === true) {
    base.truncation = {
      truncated: true,
      ...(typeof details.truncation.shown === "number" ? { shown: details.truncation.shown } : {}),
      ...(typeof details.truncation.total === "number" ? { total: details.truncation.total } : {}),
      ...(details.truncation.unknownTotal === true ? { unknownTotal: true } : {}),
    };
  }
  switch (snapshot.kind) {
    case "session":
      return {
        ...base,
        kind: "session",
        session: {
          kind: "session",
          ...(typeof snapshot.adapter === "string" ? { adapterLabel: snapshot.adapter } : {}),
          ...(typeof snapshot.programLabel === "string" ? { programLabel: snapshot.programLabel } : {}),
          ...(typeof snapshot.stopReason === "string" ? { stopReason: snapshot.stopReason } : {}),
          ...(isLocation(snapshot.location) ? { location: snapshot.location } : {}),
          ...(typeof snapshot.state === "string" ? { sessionState: snapshot.state } : {}),
        },
      };
    case "breakpoints":
      return {
        ...base,
        kind: "breakpoints",
        breakpoints: Array.isArray(snapshot.breakpoints)
          ? snapshot.breakpoints.filter(isBreakpoint).map((entry) => ({ ...entry }))
          : [],
      };
    case "threads":
      return {
        ...base,
        kind: "threads",
        threads: Array.isArray(snapshot.threads) ? snapshot.threads.filter(isThread).map((entry) => ({ ...entry })) : [],
      };
    case "stack":
      return {
        ...base,
        kind: "stack",
        frames: Array.isArray(snapshot.frames) ? snapshot.frames.filter(isFrame).map((entry) => ({ ...entry })) : [],
      };
    case "scopes":
      return {
        ...base,
        kind: "scopes",
        scopes: Array.isArray(snapshot.scopes)
          ? snapshot.scopes.filter((entry): entry is { name: string; expensive: boolean } => isRecord(entry) && typeof entry.name === "string")
          : [],
      };
    case "variables":
      return {
        ...base,
        kind: "variables",
        variables: Array.isArray(snapshot.variables) ? snapshot.variables.filter(isVariable).map((entry) => ({ ...entry })) : [],
      };
    case "output":
      return {
        ...base,
        kind: "output",
        output: {
          lines: Array.isArray(snapshot.lines) ? snapshot.lines.filter((line): line is string => typeof line === "string") : [],
          lost: snapshot.lost === true,
          truncated: snapshot.truncated === true,
        },
      };
    case "message":
      return {
        ...base,
        kind: "message",
        messageView: {
          message: typeof snapshot.message === "string" ? snapshot.message : "",
          ...(snapshot.tone === "muted" || snapshot.tone === "warning" || snapshot.tone === "error" ? { tone: snapshot.tone } : {}),
        },
      };
    default:
      return undefined;
  }
}

export function toToolStatus(status: string): DebugToolStatusLike {
  if (status === "ok") return "success";
  if (status === "pending") return "pending";
  if (status === "partial") return "unknown";
  if (status === "error" || status === "denied") return "error";
  return "unknown";
}

function noticeFor(status: string): string | undefined {
  if (status === "ok" || status === "pending") return undefined;
  return `status: ${status}`;
}

export function isDebugDetails(value: unknown): value is DetailsV1 {
  return isRecord(value) && value.kind === "pi-dap" && value.version === 1;
}

function isLocation(value: unknown): value is DebugLocationLike {
  return isRecord(value) && typeof value.path === "string" && typeof value.line === "number";
}

function isBreakpoint(value: unknown): value is { path: string; requestedLine: number; verified: boolean; actualLine?: number; message?: string } {
  return isRecord(value) && typeof value.path === "string" && typeof value.requestedLine === "number" && typeof value.verified === "boolean";
}

function isThread(value: unknown): value is { id: number; name: string; state: "stopped" | "running" | "unknown" } {
  return (
    isRecord(value) &&
    typeof value.id === "number" &&
    typeof value.name === "string" &&
    (value.state === "stopped" || value.state === "running" || value.state === "unknown")
  );
}

function isFrame(value: unknown): value is { name: string; location?: DebugLocationLike } {
  return isRecord(value) && typeof value.name === "string";
}

function isVariable(value: unknown): value is { name: string; valuePreview: string; hasChildren: boolean; type?: string } {
  return isRecord(value) && typeof value.name === "string" && typeof value.valuePreview === "string" && typeof value.hasChildren === "boolean";
}

export function snapshotKind(details: DetailsV1): DebugSnapshot["kind"] {
  return details.snapshot.kind;
}
