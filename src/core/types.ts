export type State =
  | "starting"
  | "configuring"
  | "running"
  | "stopped"
  | "terminating"
  | "terminated"
  | "failed"
  | "cleanup_failed"
  | "unknown";

export type DebugStatus =
  | "ok"
  | "partial"
  | "pending"
  | "unsupported"
  | "unavailable"
  | "timeout"
  | "cancelled"
  | "denied"
  | "stale"
  | "error";

export interface SessionIdentity {
  owner: string;
  id: string;
  generation: number;
  root: string;
}

export interface StopIdentity {
  session: SessionIdentity;
  epoch: number;
}

export interface DebugResult<T> {
  status: DebugStatus;
  state: State;
  data?: T;
  warnings?: string[];
  code?: string;
}

export type DebugAction =
  | "launch"
  | "attach"
  | "set_breakpoint"
  | "remove_breakpoint"
  | "sync_breakpoints"
  | "continue"
  | "pause"
  | "step_in"
  | "step_over"
  | "step_out"
  | "threads"
  | "stack_trace"
  | "scopes"
  | "variables"
  | "evaluate"
  | "output"
  | "status"
  | "terminate";

export interface SourceLocation {
  path: string;
  line: number;
  column?: number;
}

export interface ThreadInfo {
  id: number;
  name: string;
  stopped: "stopped" | "running" | "unknown";
}

export interface StackFrameInfo {
  handle: string;
  name: string;
  location?: SourceLocation;
  /** Adapter 原始 frameId 只在本地 handle store 保存，不返回模型。 */
  rawFrameId?: number;
}

export interface ScopeInfo {
  handle: string;
  name: string;
  expensive: boolean;
}

export interface VariableInfo {
  handle?: string;
  name: string;
  type?: string;
  value: string;
  hasChildren: boolean;
}

export interface BreakpointInfo {
  path: string;
  requestedLine: number;
  actualLine?: number;
  verified: boolean;
  message?: string;
}

export interface EvaluateInfo {
  expressionResult: string;
  type?: string;
  hasChildren: boolean;
  handle?: string;
}

export interface SessionSnapshot {
  adapter: string;
  sessionId: string;
  generation: number;
  state: State;
  program?: string;
  stopReason?: string;
  location?: SourceLocation;
  threads: ThreadInfo[];
  capabilities: string[];
  sourceChanged?: boolean;
  lastEvent?: string;
}

export function ok<T>(state: State, data?: T, warnings?: string[]): DebugResult<T> {
  return { status: "ok", state, ...(data === undefined ? {} : { data }), ...(warnings === undefined ? {} : { warnings }) };
}

export function failed<T>(status: DebugStatus, state: State, code: string, warnings?: string[]): DebugResult<T> {
  return { status, state, code, ...(warnings === undefined ? {} : { warnings }) };
}

export function isTerminal(state: State): boolean {
  return state === "terminated" || state === "failed" || state === "cleanup_failed";
}

export function isLive(state: State): boolean {
  return state === "starting" || state === "configuring" || state === "running" || state === "stopped" || state === "unknown";
}

export function isStopped(state: State): boolean {
  return state === "stopped";
}

export interface CleanupResultLike {
  session: "released";
  adapter: "released" | "failed";
  target: "exited" | "detached" | "unknown" | "failed";
  residual: string[];
}
