export type DebugActionName =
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

export interface BreakpointInput {
  file: string;
  line: number;
}

export interface DebugToolInput {
  action: DebugActionName;
  adapter?: string;
  program?: string;
  profile?: string;
  args?: string[];
  cwd?: string;
  breakpoints?: BreakpointInput[];
  file?: string;
  line?: number;
  thread?: number;
  handle?: string;
  expression?: string;
  limit?: number;
  cursor?: string;
  acknowledge_detach?: boolean;
}
