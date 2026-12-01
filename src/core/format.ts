import type { DebugActionName } from "./actions.js";
import { boundText, HARD_OUTPUT_BYTES } from "./result.js";
import type {
  BreakpointInfo,
  CleanupResultLike,
  DebugResult,
  EvaluateInfo,
  ScopeInfo,
  SessionSnapshot,
  StackFrameInfo,
  ThreadInfo,
  VariableInfo,
} from "./types.js";

export function formatResult(action: DebugActionName, result: DebugResult<unknown>, root: string): string {
  const lines: string[] = [];
  const meta = [`status: ${result.status}`, `state: ${result.state}`];
  if (result.code !== undefined) meta.push(`code: ${result.code}`);
  lines.push(`${action} — ${meta.join(", ")}`);
  for (const warning of result.warnings ?? []) lines.push(`warning: ${warning}`);
  const body = formatData(action, result, root);
  if (body.length > 0) lines.push(body);
  if (result.status !== "ok" && body.length === 0) lines.push("operation did not complete");
  return boundText(lines.join("\n"), HARD_OUTPUT_BYTES).text;
}

function formatData(action: DebugActionName, result: DebugResult<unknown>, root: string): string {
  switch (action) {
    case "launch":
    case "attach": {
      const snapshot = result.data as SessionSnapshot | undefined;
      if (snapshot === undefined) return "";
      return [
        `session: ${snapshot.sessionId} (generation ${snapshot.generation})`,
        `adapter: ${snapshot.adapter}`,
        ...(snapshot.program === undefined ? [] : [`program: ${display(root, snapshot.program)}`]),
        ...(snapshot.stopReason === undefined ? [] : [`stop: ${snapshot.stopReason}`]),
        ...(snapshot.location === undefined ? [] : [`location: ${display(root, snapshot.location.path)}:${snapshot.location.line}`]),
        ...(snapshot.threads.length === 0 ? [] : [`threads: ${snapshot.threads.map((thread) => `${thread.id}:${thread.name}(${thread.stopped})`).join(", ")}`]),
      ].join("\n");
    }
    case "status": {
      const snapshot = result.data as SessionSnapshot | undefined;
      if (snapshot === undefined) return "no live session";
      return [
        `session: ${snapshot.sessionId} (generation ${snapshot.generation})`,
        `adapter: ${snapshot.adapter} state: ${snapshot.state}`,
        ...(snapshot.program === undefined ? [] : [`program: ${display(root, snapshot.program)}`]),
        ...(snapshot.stopReason === undefined ? [] : [`stop: ${snapshot.stopReason}`]),
        ...(snapshot.location === undefined ? [] : [`location: ${display(root, snapshot.location.path)}:${snapshot.location.line}`]),
        ...(snapshot.threads.length === 0 ? [] : [`threads: ${snapshot.threads.map((thread) => `${thread.id}:${thread.name}(${thread.stopped})`).join(", ")}`]),
        ...(snapshot.capabilities.length === 0 ? [] : [`capabilities: ${snapshot.capabilities.join(",")}`]),
      ].join("\n");
    }
    case "set_breakpoint":
    case "remove_breakpoint":
    case "sync_breakpoints": {
      const data = result.data;
      const list = (Array.isArray(data) ? data : data === undefined ? [] : [data]) as BreakpointInfo[];
      if (list.length === 0) return "no breakpoints remain for this file";
      return list
        .map((entry) =>
          `${entry.verified ? "✓" : "✗"} ${display(root, entry.path)}:${entry.actualLine ?? entry.requestedLine}${entry.verified ? "" : ` (unverified${entry.message === undefined ? "" : `: ${entry.message}`})`}`,
        )
        .join("\n");
    }
    case "threads": {
      const threads = (result.data as ThreadInfo[] | undefined) ?? [];
      if (threads.length === 0) return "no threads reported";
      return threads.map((thread) => `${thread.id}\t${thread.stopped}\t${thread.name}`).join("\n");
    }
    case "stack_trace": {
      const frames = (result.data as StackFrameInfo[] | undefined) ?? [];
      if (frames.length === 0) return "no stack frames";
      return frames
        .map((frame, index) => {
          const location =
            frame.location === undefined ? "" : ` at ${display(root, frame.location.path)}:${frame.location.line}`;
          return `#${index} ${frame.name}${location} [${frame.handle}]`;
        })
        .join("\n");
    }
    case "scopes": {
      const scopes = (result.data as ScopeInfo[] | undefined) ?? [];
      return scopes.map((scope) => `${scope.name}${scope.expensive ? " (expensive)" : ""} [${scope.handle}]`).join("\n");
    }
    case "variables": {
      const variables = (result.data as VariableInfo[] | undefined) ?? [];
      return variables
        .map((variable) => {
          const prefix = variable.hasChildren ? "▸" : " ";
          return `${prefix} ${variable.name}${variable.type === undefined ? "" : `: ${variable.type}`} = ${variable.value}${variable.handle === undefined ? "" : ` [${variable.handle}]`}`;
        })
        .join("\n");
    }
    case "evaluate": {
      const data = result.data as EvaluateInfo | undefined;
      if (data === undefined) return "";
      return `${data.type === undefined ? "" : `${data.type} `}${data.expressionResult}${data.handle === undefined ? "" : ` [${data.handle}]`}`;
    }
    case "output": {
      const data = result.data as { text?: string; lost?: boolean; truncated?: boolean; nextCursor?: string } | undefined;
      if (data === undefined) return "";
      const header = [
        ...(data.lost === true ? ["[lost: earlier output was dropped]"] : []),
        ...(data.truncated === true ? ["[truncated]"] : []),
        ...(data.nextCursor === undefined ? [] : [`[cursor: ${data.nextCursor}]`]),
      ];
      return [...header, data.text ?? ""].join("\n").trim();
    }
    case "continue":
    case "pause":
    case "step_in":
    case "step_over":
    case "step_out": {
      const data = result.data as { location?: { path: string; line: number }; threads?: ThreadInfo[] } | undefined;
      if (data === undefined) return "";
      return data.location === undefined
        ? `state: ${result.state}`
        : `stopped at ${display(root, data.location.path)}:${data.location.line}`;
    }
    case "terminate": {
      const data = result.data as CleanupResultLike | undefined;
      if (data === undefined) return "";
      return `session: ${data.session}, adapter: ${data.adapter}, target: ${data.target}${data.residual.length === 0 ? "" : `\nresidual: ${data.residual.join("; ")}`}`;
    }
    default:
      return "";
  }
}

function display(root: string, path: string): string {
  if (!path.startsWith(root)) return path;
  const rest = path.slice(root.length).replace(/^[\\/]/, "");
  return rest.length === 0 ? "." : rest;
}
