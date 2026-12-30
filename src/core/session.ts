import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DapClient, ProtocolError, streamsTransport } from "../protocol/client.js";
import { isAborted } from "../platform/abort.js";
import { connectLoopback } from "../platform/socket.js";
import type { AdapterDescriptor } from "../adapters/registry.js";
import type { ResolvedAdapter } from "../adapters/resolve.js";
import type { ManagedProcess } from "../platform/process.js";
import type { PathRule } from "../adapters/registry.js";
import type { CompiledPathMapping } from "./paths.js";
import { terminateProcessGroup } from "../platform/process.js";
import { BreakpointStore } from "./breakpoints.js";
import { CursorStore } from "./cursors.js";
import { HandleStore } from "./handles.js";
import { OutputRing, VALUE_PREVIEW_CHARS, boundText, clipValue, type OutputStream } from "./result.js";
import type {
  BreakpointInfo,
  DebugResult,
  EvaluateInfo,
  ScopeInfo,
  SessionIdentity,
  SessionSnapshot,
  SourceLocation,
  StackFrameInfo,
  State,
  ThreadInfo,
  VariableInfo,
} from "./types.js";
import { failed, ok } from "./types.js";

export interface SessionOptions {
  identity: SessionIdentity;
  adapter: ResolvedAdapter;
  descriptor: AdapterDescriptor;
  client: DapClient;
  process?: ManagedProcess;
  endpoint?: { host: string; port: number };
  startupTimeoutMs: number;
  controlStopTimeoutMs?: number;
  requestTimeoutMs?: number;
  externalTarget?: boolean;
  connectionRef?: string;
}

interface ChildTarget {
  id: string;
  name: string;
  client: DapClient;
  state: State;
  stopReason?: string;
  stopThreadId?: number;
  allThreadsStopped: boolean;
  threads: Map<number, ThreadInfo>;
  location?: SourceLocation;
}

interface PendingChild {
  id: string;
  controller: AbortController;
  promise: Promise<void>;
}

export interface CleanupResult {
  session: "released";
  adapter: "released" | "failed";
  target: "exited" | "detached" | "unknown" | "failed";
  residual: string[];
}

export interface LaunchHandshake {
  program: string;
  args: readonly string[];
  cwd: string;
  stopOnEntry: boolean;
  breakpoints: Readonly<Record<string, readonly number[]>>;
  pathRules?: readonly PathRule[];
  java?: {
    mainClass?: string;
    classPaths?: readonly string[];
    modulePaths?: readonly string[];
    sourcePaths?: readonly string[];
  };
}

export interface AttachHandshake {
  cwd: string;
  breakpoints: Readonly<Record<string, readonly number[]>>;
}

const DEFAULT_CONTROL_STOP_TIMEOUT_MS = 5_000;
const MAX_CONTROL_STOP_TIMEOUT_MS = 30_000;
const INITIAL_STOP_GRACE_MS = 250;
const MAX_STACK_LIMIT = 50;
const MAX_THREAD_LIMIT = 100;
const MAX_VARIABLE_LIMIT = 100;

interface SessionEvents {
  initialized: [];
  stopped: [{ reason: string; threadId?: number; allThreadsStopped: boolean; targetId?: string }];
  continued: [];
  terminated: [];
  exited: [{ exitCode?: number }];
  breakpoint: [{ reason: string }];
  output: [{ stream: OutputStream; text: string }];
  cleanup: [CleanupResult];
}

export class DebugSession {
  readonly identity: SessionIdentity;
  readonly descriptor: AdapterDescriptor;
  readonly breakpoints = new BreakpointStore();
  readonly handles = new HandleStore();
  readonly cursors = new CursorStore();
  readonly output = new OutputRing();
  readonly startedAt = Date.now();
  readonly externalTarget: boolean;
  readonly connectionRef: string | undefined;

  private readonly client: DapClient;
  private readonly processHandle: ManagedProcess | undefined;
  private readonly startupTimeoutMs: number;
  private readonly controlStopTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly events = new EventEmitter<SessionEvents>();
  private stateValue: State = "starting";
  private eventSeq = 0;
  private readonly stoppedSeq = new Map<string, number>();
  private readonly targetStopped = new Map<string, boolean>();
  private readonly detachFailures = new Map<string, string>();
  private stopEpochValue = 0;
  private stopReason: string | undefined;
  private stopThreadId: number | undefined;
  private allThreadsStopped = false;
  private location: SourceLocation | undefined;
  private capabilities: Record<string, boolean> = {};
  private lastEvent: string | undefined;
  private program: string | undefined;
  private readonly threads = new Map<number, ThreadInfo>();
  private cleanupPromise: Promise<CleanupResult> | undefined;
  private disposed = false;
  private sourceHash: string | undefined;
  private sourceChanged = false;
  private pathMapping: CompiledPathMapping | undefined;
  private startArguments: Record<string, unknown> = {};
  private rootClient: DapClient;
  private rootPromoted = false;
  private readonly children = new Map<string, ChildTarget>();
  private readonly pendingChildren = new Map<string, PendingChild>();
  private nextChildId = 0;
  private readonly threadDirectory = new Map<number, { targetId?: string; raw: number }>();
  private readonly syntheticThreads = new Map<string, number>();
  private nextSyntheticThreadId = 100_000;
  private threadCache: ThreadInfo[] = [];
  private readonly endpoint: { host: string; port: number } | undefined;

  constructor(options: SessionOptions) {
    this.identity = options.identity;
    this.descriptor = options.descriptor;
    this.client = options.client;
    this.rootClient = options.client;
    this.processHandle = options.process;
    this.startupTimeoutMs = options.startupTimeoutMs;
    this.controlStopTimeoutMs = Math.min(
      Math.max(options.controlStopTimeoutMs ?? DEFAULT_CONTROL_STOP_TIMEOUT_MS, 1_000),
      MAX_CONTROL_STOP_TIMEOUT_MS,
    );
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.externalTarget = options.externalTarget === true;
    this.connectionRef = options.connectionRef;
    this.endpoint = options.endpoint;
    this.client.onEvent((event) => this.onEvent(event.event, event.body));
    this.client.onClose((error) => this.onTransportClose(error));
    this.client.registerReverseHandler("startDebugging", (request) => this.onStartDebuggingRequest(request));
  }

  get state(): State {
    return this.stateValue;
  }

  get epoch(): number {
    return this.stopEpochValue;
  }

  get sessionId(): string {
    return this.identity.id;
  }

  get eventCounter(): number {
    return this.eventSeq;
  }

  onCleanup(listener: (result: CleanupResult) => void): () => void {
    this.events.on("cleanup", listener);
    return () => this.events.off("cleanup", listener);
  }

  // ---------------------------------------------------------------- lifecycle

  async startLaunch(
    handshake: LaunchHandshake,
    pathMapping?: CompiledPathMapping,
    signal?: AbortSignal,
  ): Promise<DebugResult<SessionSnapshot>> {
    this.program = handshake.program;
    this.pathMapping = pathMapping;
    return this.handshake("launch", this.descriptor.launchArguments({
      program: handshake.program,
      args: handshake.args,
      cwd: handshake.cwd,
      stopOnEntry: handshake.stopOnEntry,
      pathMappings: handshake.pathRules ?? [],
      ...(handshake.java === undefined ? {} : { java: handshake.java }),
    }), handshake.breakpoints, signal);
  }

  async startAttach(
    handshake: AttachHandshake,
    attachArgs: Record<string, unknown>,
    pathMapping?: CompiledPathMapping,
    signal?: AbortSignal,
  ): Promise<DebugResult<SessionSnapshot>> {
    this.pathMapping = pathMapping;
    return this.handshake("attach", attachArgs, handshake.breakpoints, signal);
  }

  private async handshake(
    mode: "launch" | "attach",
    args: Record<string, unknown>,
    initial: Readonly<Record<string, readonly number[]>>,
    signal?: AbortSignal,
  ): Promise<DebugResult<SessionSnapshot>> {
    this.breakpoints.replace(initial);
    this.startArguments = args;
    const deadline = Date.now() + this.startupTimeoutMs;
    const initialized = Promise.withResolvers<void>();
    let sawInitialized = false;
    const onInitialized = (): void => {
      if (sawInitialized) return;
      sawInitialized = true;
      initialized.resolve();
    };
    this.events.on("initialized", onInitialized);
    try {
      if (isAborted(signal)) return await this.cancelHandshake();
      try {
        const body = await this.client.request<Record<string, unknown>>(
          "initialize",
          {
            clientID: "pi-dap",
            clientName: "pi-dap",
            adapterID: this.descriptor.id,
            linesStartAt1: true,
            columnsStartAt1: true,
            pathFormat: "path",
            supportsVariableType: true,
            supportsVariablePaging: true,
            supportsInvalidatedEvent: true,
            supportsRunInTerminalRequest: false,
            supportsStartDebuggingRequest: this.descriptor.clientCapabilities?.["supportsStartDebuggingRequest"] === true,
          },
          requestOptions(Math.min(10_000, remaining(deadline)), signal),
        );
        this.capabilities = readCapabilities(body);
        this.transition("configuring");
      } catch (error) {
        return await this.handshakeFailure(error);
      }
      if (isAborted(signal)) return await this.cancelHandshake();

      const startRequest = this.client.request(
        mode,
        args,
        requestOptions(Math.max(1, Math.min(this.startupTimeoutMs, remaining(deadline))), signal),
      );
      void startRequest.catch(() => undefined);
      // launch/attach 的响应可能等到 configurationDone 之后才到，因此先并行等 initialized。
      try {
        await Promise.race([
          initialized.promise,
          startRequest.then(() => undefined),
          delay(Math.min(10_000, remaining(deadline))).then(() => undefined),
        ]);
      } catch {
        // 响应失败在下面统一处理。
      }
      if (isAborted(signal)) {
        await settle(startRequest);
        return await this.cancelHandshake();
      }

      try {
        await this.configureBreakpoints(signal);
      } catch (error) {
        return await this.handshakeFailure(error);
      }

      const response = await settle(startRequest);
      if (!response.ok) {
        if (isCancelledError(response.error)) return await this.cancelHandshake();
        await this.requestCleanup("handshake failure");
        return failed("error", this.stateValue, "E_HANDSHAKE", [response.error.message]);
      }
      if (isAborted(signal)) return await this.cancelHandshake();
      this.transitionAfterHandshake();
      await this.settleInitialStop(deadline);
      if (isAborted(signal)) return await this.cancelHandshake();
      return ok(this.stateValue, this.snapshot());
    } finally {
      this.events.off("initialized", onInitialized);
    }
  }

  private async configureBreakpoints(signal?: AbortSignal): Promise<void> {
    const configured = this.capabilities["supportsConfigurationDoneRequest"] === true;
    if (isAborted(signal)) throw new ProtocolError("E_CANCELLED", "operation cancelled");
    await this.rpc("setExceptionBreakpoints", { filters: [] }, requestOptions(10_000, signal)).catch((error) => {
      if (isCancelledError(error)) throw error;
    });
    if (isAborted(signal)) throw new ProtocolError("E_CANCELLED", "operation cancelled");
    for (const path of this.breakpoints.files()) {
      await this.sendBreakpoints(path, this.breakpoints.currentRevision, signal);
    }
    if (configured) await this.rpc("configurationDone", {}, requestOptions(10_000, signal));
  }

  private transitionAfterHandshake(): void {
    if (this.stateValue === "stopped") return;
    if (this.stateValue === "terminated" || this.stateValue === "failed") return;
    if (this.stateValue === "configuring" || this.stateValue === "starting") this.transition("running");
  }

  private async settleInitialStop(deadline: number): Promise<void> {
    if (this.stateValue !== "running") return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const onStop = (): void => resolve();
    this.events.on("stopped", onStop);
    this.events.on("terminated", onStop);
    const timer = setTimeout(resolve, Math.max(0, Math.min(INITIAL_STOP_GRACE_MS, deadline - Date.now())));
    timer.unref?.();
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      this.events.off("stopped", onStop);
      this.events.off("terminated", onStop);
    }
  }

  private async handshakeFailure(error: unknown): Promise<DebugResult<SessionSnapshot>> {
    if (isCancelledError(error)) return this.cancelHandshake();
    this.transition("failed");
    void this.requestCleanup("handshake failure");
    const message = error instanceof Error ? error.message : String(error);
    return failed("error", this.stateValue, "E_HANDSHAKE", [message]);
  }

  private async cancelHandshake(): Promise<DebugResult<SessionSnapshot>> {
    const cleanup = await this.requestCleanup("operation cancelled");
    if (cleanup.adapter === "failed" || cleanup.target === "failed" || cleanup.residual.length > 0) {
      return failed("error", this.stateValue, "E_CLEANUP_FAILED", cleanup.residual);
    }
    return failed("cancelled", this.stateValue, "E_CANCELLED", ["operation cancelled"]);
  }

  // ------------------------------------------------------------------ actions

  async setBreakpoint(path: string, line: number, signal?: AbortSignal): Promise<DebugResult<BreakpointInfo>> {
    const result = this.breakpoints.set(path, line);
    if (!result.ok) return failed("error", this.stateValue, result.code, [result.message]);
    return this.pushBreakpoints(path, result.revision, line, signal);
  }

  async removeBreakpoint(path: string, line: number, signal?: AbortSignal): Promise<DebugResult<BreakpointInfo[]>> {
    const result = this.breakpoints.remove(path, line);
    const push = await this.pushBreakpoints(path, result.revision, line, signal);
    if (push.status !== "ok") {
      return {
        status: push.status,
        state: this.stateValue,
        ...(push.code === undefined ? {} : { code: push.code }),
        ...(push.warnings === undefined ? {} : { warnings: push.warnings }),
      };
    }
    return ok(this.stateValue, this.breakpoints.lines(path).map((requested) => this.describeBreakpoint(path, requested)));
  }

  async syncBreakpoints(path: string, signal?: AbortSignal): Promise<DebugResult<BreakpointInfo[]>> {
    const revision = this.breakpoints.currentRevision;
    const result = await this.pushBreakpoints(path, revision, undefined, signal);
    if (result.status !== "ok") {
      return {
        status: result.status,
        state: this.stateValue,
        ...(result.code === undefined ? {} : { code: result.code }),
        ...(result.warnings === undefined ? {} : { warnings: result.warnings }),
      };
    }
    return ok(this.stateValue, this.breakpoints.lines(path).map((requested) => this.describeBreakpoint(path, requested)));
  }

  private async pushBreakpoints(
    path: string,
    revision: number,
    line: number | undefined,
    signal?: AbortSignal,
  ): Promise<DebugResult<BreakpointInfo>> {
    if (!this.isControlAvailable()) {
      this.breakpoints.markUnknown(path);
      return failed("unavailable", this.stateValue, "E_STATE", ["session is not accepting control requests"]);
    }
    try {
      const body = await this.sendBreakpoints(path, revision, signal);
      const info = line === undefined
        ? this.describeBreakpoint(path, 0)
        : body.find((breakpoint) => breakpoint.requestedLine === line) ?? this.describeBreakpoint(path, line);
      return ok(this.stateValue, info);
    } catch (error) {
      this.breakpoints.markUnknown(path);
      if (isCancelledError(error)) return this.cancelledResult();
      const message = error instanceof Error ? error.message : String(error);
      return failed("error", this.stateValue, "E_BREAKPOINT", [message]);
    }
  }

  private async sendBreakpoints(path: string, revision: number, signal?: AbortSignal): Promise<BreakpointInfo[]> {
    if (isAborted(signal)) throw new ProtocolError("E_CANCELLED", "operation cancelled");
    const breakpoints = this.breakpoints.lines(path);
    const remotePath = this.pathMapping?.toRemote(path) ?? path;
    const targets: (string | undefined)[] = [undefined, ...this.children.keys()];
    const results = await Promise.allSettled(
      targets.map((targetId) =>
        this.rpcFor<{ breakpoints?: unknown[] }>(
          targetId,
          "setBreakpoints",
          {
            source: { path: remotePath },
            breakpoints: breakpoints.map((line) => ({ line })),
            sourceModified: this.sourceChanged,
          },
          requestOptions(this.requestTimeoutMs, signal),
        ),
      ),
    );
    if (isAborted(signal)) throw new ProtocolError("E_CANCELLED", "operation cancelled");
    const success = results.find((entry): entry is PromiseFulfilledResult<{ breakpoints?: unknown[] }> => entry.status === "fulfilled");
    if (success === undefined) {
      const failure = results.find((entry): entry is PromiseRejectedResult => entry.status === "rejected");
      throw failure?.reason ?? new Error("setBreakpoints failed on all targets");
    }
    const raw = Array.isArray(success.value?.breakpoints) ? success.value.breakpoints : [];
    const mapped: BreakpointInfo[] = raw.slice(0, breakpoints.length).map((entry, index) => {
      const record = isObject(entry) ? entry : {};
      return {
        path,
        requestedLine: breakpoints[index] ?? 0,
        ...(typeof record.line === "number" ? { actualLine: record.line } : {}),
        verified: record.verified === true,
        ...(typeof record.message === "string" ? { message: record.message } : {}),
      };
    });
    this.breakpoints.confirm(path, revision, mapped, "confirmed");
    return mapped;
  }

  private describeBreakpoint(path: string, requestedLine: number): BreakpointInfo {
    const confirmed = this.breakpoints.confirmedFor(path)?.breakpoints.find((entry) => entry.requestedLine === requestedLine);
    return confirmed ?? { path, requestedLine, verified: false, message: "not yet confirmed by adapter" };
  }

  async resume(
    action: "continue" | "step_in" | "step_over" | "step_out" | "pause",
    thread: number | undefined,
    signal?: AbortSignal,
  ): Promise<DebugResult<{ threads: ThreadInfo[]; location?: SourceLocation }>> {
    if (!this.isControlAvailable()) {
      return failed("unavailable", this.stateValue, "E_STATE", ["session is not accepting control requests"]);
    }
    if (isAborted(signal)) return this.cancelledResult();
    const selection = this.selectThread(thread, action === "pause" ? "running" : "stopped");
    if (!selection.ok) return failed(selection.code === "E_THREAD_REQUIRED" ? "partial" : "error", this.stateValue, selection.code, [selection.message]);
    const commands = {
      continue: "continue",
      pause: "pause",
      step_in: "stepIn",
      step_over: "next",
      step_out: "stepOut",
    } as const;
    const command = commands[action];
    const body = { threadId: selection.rawId };
    const stopBaseline = this.stopSeqFor(selection.targetId);
    if (action !== "pause") this.handles.invalidate();
    try {
      await this.rpcFor(selection.targetId, command, body, requestOptions(10_000, signal));
    } catch (error) {
      const protocol = error instanceof ProtocolError ? error : undefined;
      if (protocol?.code === "E_SERVER") {
        return failed("error", this.stateValue, "E_CONTROL", [protocol.message]);
      }
      if (protocol?.code === "E_CANCELLED") return this.cancelledResult();
      this.transition("unknown");
      return failed("timeout", "unknown", "E_CONTROL_UNKNOWN", [protocol?.message ?? String(error)]);
    }
    const stopArrived = this.stopSeqFor(selection.targetId) > stopBaseline && this.isTargetStopped(selection.targetId);
    if (action === "continue") {
      if (stopArrived) return this.controlOutcome();
      this.markTargetRunning(selection.targetId);
      return this.controlOutcome();
    }
    if (stopArrived) return this.controlOutcome();
    this.markTargetRunning(selection.targetId);
    const stopped = await this.waitForStop(stopBaseline, this.controlStopTimeoutMs, selection.targetId, signal);
    if (isAborted(signal)) return this.cancelledResult();
    if (stopped === undefined) {
      this.markTargetRunning(selection.targetId);
      return this.controlOutcome();
    }
    return this.controlOutcome();
  }

  private controlOutcome(): DebugResult<{ threads: ThreadInfo[]; location?: SourceLocation }> {
    const data: { threads: ThreadInfo[]; location?: SourceLocation } = { threads: this.threadList() };
    if (this.location !== undefined) data.location = this.location;
    return ok(this.stateValue, data);
  }

  async getThreads(signal?: AbortSignal): Promise<DebugResult<ThreadInfo[]>> {
    if (!this.isAlive()) return failed("unavailable", this.stateValue, "E_STATE", ["no live debug session"]);
    if (isAborted(signal)) return this.cancelledResult();
    const directory = new Map<number, { targetId?: string; raw: number }>();
    const threads: ThreadInfo[] = [];
    try {
      const body = await this.rootClient.request<{ threads?: unknown[] }>("threads", {}, requestOptions(10_000, signal));
      const raw = Array.isArray(body?.threads) ? body.threads : [];
      for (const entry of raw.slice(0, MAX_THREAD_LIMIT)) {
        if (!isObject(entry) || typeof entry.id !== "number") continue;
        const known = this.threads.get(entry.id);
        const info: ThreadInfo = {
          id: entry.id,
          name: typeof entry.name === "string" ? entry.name : `thread ${entry.id}`,
          stopped: known?.stopped ?? this.defaultThreadState(entry.id),
        };
        threads.push(info);
        this.threads.set(entry.id, info);
        directory.set(entry.id, { raw: entry.id });
      }
    } catch (error) {
      if (isCancelledError(error)) return this.cancelledResult();
      // 根目标不可查询时仍可列出子目标。
    }
    for (const [targetId, target] of this.children) {
      if (isAborted(signal)) return this.cancelledResult();
      try {
        const body = await target.client.request<{ threads?: unknown[] }>("threads", {}, requestOptions(5_000, signal));
        const raw = Array.isArray(body?.threads) ? body.threads : [];
        for (const entry of raw) {
          if (!isObject(entry) || typeof entry.id !== "number") continue;
          if (threads.length >= MAX_THREAD_LIMIT) break;
          const key = `${targetId}:${entry.id}`;
          let synthetic = this.syntheticThreads.get(key);
          if (synthetic === undefined) {
            synthetic = this.nextSyntheticThreadId++;
            this.syntheticThreads.set(key, synthetic);
          }
          const label = typeof entry.name === "string" ? entry.name : `thread ${entry.id}`;
          threads.push({
            id: synthetic,
            name: `[${target.name}] ${label}`,
            stopped: target.state === "stopped" ? (target.allThreadsStopped || target.stopThreadId === entry.id ? "stopped" : "unknown") : "running",
          });
          directory.set(synthetic, { targetId, raw: entry.id });
        }
      } catch (error) {
        if (isCancelledError(error)) return this.cancelledResult();
        // 子目标可能已结束。
      }
    }
    this.threadDirectory.clear();
    for (const [id, entry] of directory) this.threadDirectory.set(id, entry);
    this.threadCache = threads;
    if (threads.length === 0 && this.stopThreadId !== undefined) {
      const fallback = this.threads.get(this.stopThreadId);
      if (fallback !== undefined) return ok(this.stateValue, [fallback]);
    }
    return ok(this.stateValue, threads);
  }

  async stackTrace(
    thread: number | undefined,
    limit = 10,
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<DebugResult<StackFrameInfo[]>> {
    if (isAborted(signal)) return this.cancelledResult();
    const levels = clamp(limit, 1, MAX_STACK_LIMIT);
    let startFrame = 0;
    let cursorResolved = false;
    if (cursor !== undefined && thread !== undefined) {
      const resolved = this.cursors.resolve(cursor, {
        owner: this.identity.owner,
        session: this.identity.id,
        generation: this.identity.generation,
        action: "stack_trace",
        object: `thread:${thread}`,
        stopEpoch: this.stopEpochValue,
        referenceRevision: this.handles.referenceRevision,
      });
      if (!resolved.ok) return failed("stale", this.stateValue, resolved.code, [resolved.message]);
      startFrame = resolved.record.offset;
      cursorResolved = true;
    }
    const selection = this.selectThread(thread, "stopped");
    if (!selection.ok) return failed(selection.code === "E_THREAD_REQUIRED" ? "partial" : "error", this.stateValue, selection.code, [selection.message]);
    if (cursor !== undefined && !cursorResolved) {
      const resolved = this.cursors.resolve(cursor, {
        owner: this.identity.owner,
        session: this.identity.id,
        generation: this.identity.generation,
        action: "stack_trace",
        object: `thread:${selection.thread.id}`,
        stopEpoch: this.stopEpochValue,
        referenceRevision: this.handles.referenceRevision,
      });
      if (!resolved.ok) return failed("stale", this.stateValue, resolved.code, [resolved.message]);
      startFrame = resolved.record.offset;
    }
    const revision = this.handles.referenceRevision;
    const epoch = this.stopEpochValue;
    try {
      const body = await this.rpcFor<{ stackFrames?: unknown[]; totalFrames?: number }>(
        selection.targetId,
        "stackTrace",
        { threadId: selection.rawId, startFrame, levels },
        requestOptions(10_000, signal),
      );
      if (!this.referenceStillValid(epoch, revision, selection.thread.id)) {
        return failed("stale", this.stateValue, "E_STALE_HANDLE", ["execution resumed while reading the stack"]);
      }
      const raw = Array.isArray(body?.stackFrames) ? body.stackFrames : [];
      const frames: StackFrameInfo[] = [];
      for (const entry of raw) {
        if (!isObject(entry) || typeof entry.id !== "number") continue;
        const handle = this.handles.issue("frame", entry.id, this.identity, entry.id, selection.targetId);
        if (handle === undefined) break;
        const frameLocation = this.mapFrameLocation(entry);
        frames.push({
          handle,
          name: typeof entry.name === "string" ? entry.name : `frame ${entry.id}`,
          ...(frameLocation === undefined ? {} : { location: frameLocation }),
        });
      }
      const total = typeof body?.totalFrames === "number" ? body.totalFrames : undefined;
      let nextCursor: string | undefined;
      if ((total !== undefined && startFrame + frames.length < total) || (total === undefined && raw.length === levels)) {
        nextCursor = this.cursors.issue(
          {
            owner: this.identity.owner,
            session: this.identity.id,
            generation: this.identity.generation,
            action: "stack_trace",
            object: `thread:${selection.thread.id}`,
            stopEpoch: epoch,
            referenceRevision: revision,
          },
          startFrame + frames.length,
        );
      }
      const warnings: string[] = [];
      if (this.handles.overflow) warnings.push("handle limit reached; results are partial");
      if (nextCursor !== undefined) warnings.push(`more frames available; cursor: ${nextCursor}`);
      return ok(this.stateValue, frames, warnings.length === 0 ? undefined : warnings);
    } catch (error) {
      if (isCancelledError(error)) return this.cancelledResult();
      return failed("error", this.stateValue, "E_PROTOCOL", [error instanceof Error ? error.message : String(error)]);
    }
  }

  async scopes(frameHandle: string, signal?: AbortSignal): Promise<DebugResult<ScopeInfo[]>> {
    if (isAborted(signal)) return this.cancelledResult();
    const resolved = this.handles.resolve(frameHandle, this.identity, ["frame"]);
    if (!resolved.ok) return failed("stale", this.stateValue, resolved.code, [resolved.message]);
    const revision = this.handles.referenceRevision;
    try {
      const body = await this.rpcFor<{ scopes?: unknown[] }>(
        resolved.record.targetId,
        "scopes",
        { frameId: resolved.record.rawFrameId ?? resolved.record.rawReference },
        requestOptions(10_000, signal),
      );
      if (!this.referenceStillValid(this.stopEpochValue, revision, undefined)) {
        return failed("stale", this.stateValue, "E_STALE_HANDLE", ["execution resumed while reading scopes"]);
      }
      const scopes: ScopeInfo[] = [];
      for (const entry of Array.isArray(body?.scopes) ? body.scopes : []) {
        if (!isObject(entry) || typeof entry.variablesReference !== "number") continue;
        const handle = this.handles.issue("scope", entry.variablesReference, this.identity, undefined, resolved.record.targetId);
        if (handle === undefined) break;
        scopes.push({
          handle,
          name: typeof entry.name === "string" ? entry.name : "scope",
          expensive: entry.expensive === true,
        });
      }
      return ok(this.stateValue, scopes);
    } catch (error) {
      if (isCancelledError(error)) return this.cancelledResult();
      return failed("error", this.stateValue, "E_PROTOCOL", [error instanceof Error ? error.message : String(error)]);
    }
  }

  async variables(
    handle: string,
    limit = 20,
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<DebugResult<VariableInfo[]>> {
    if (isAborted(signal)) return this.cancelledResult();
    const resolved = this.handles.resolve(handle, this.identity, ["scope", "variable", "evaluate"]);
    if (!resolved.ok) return failed("stale", this.stateValue, resolved.code, [resolved.message]);
    const count = clamp(limit, 1, MAX_VARIABLE_LIMIT);
    const revision = this.handles.referenceRevision;
    const epoch = this.stopEpochValue;
    const object = `handle:${handle}`;
    let start = 0;
    if (cursor !== undefined) {
      const cursorResult = this.cursors.resolve(cursor, {
        owner: this.identity.owner,
        session: this.identity.id,
        generation: this.identity.generation,
        action: "variables",
        object,
        stopEpoch: epoch,
        referenceRevision: revision,
      });
      if (!cursorResult.ok) return failed("stale", this.stateValue, cursorResult.code, [cursorResult.message]);
      start = cursorResult.record.offset;
    }
    const paging = this.capabilities["supportsVariablePaging"] === true;
    try {
      const body = await this.rpcFor<{ variables?: unknown[] }>(
        resolved.record.targetId,
        "variables",
        { variablesReference: resolved.record.rawReference, ...(paging ? { start, count } : {}) },
        requestOptions(10_000, signal),
      );
      if (!this.referenceStillValid(epoch, revision, undefined)) {
        return failed("stale", this.stateValue, "E_STALE_HANDLE", ["execution resumed while reading variables"]);
      }
      const raw = Array.isArray(body?.variables) ? body.variables : [];
      const selected = paging ? raw : raw.slice(start, start + count);
      const variables: VariableInfo[] = [];
      for (const entry of selected) {
        if (!isObject(entry) || typeof entry.name !== "string") continue;
        const reference = typeof entry.variablesReference === "number" ? entry.variablesReference : 0;
        const childHandle = reference > 0 ? this.handles.issue("variable", reference, this.identity, undefined, resolved.record.targetId) : undefined;
        if (reference > 0 && childHandle === undefined) break;
        variables.push({
          ...(childHandle === undefined ? {} : { handle: childHandle }),
          name: entry.name,
          ...(typeof entry.type === "string" ? { type: entry.type } : {}),
          value: clipValue(typeof entry.value === "string" ? entry.value : "", VALUE_PREVIEW_CHARS),
          hasChildren: reference > 0,
        });
      }
      const warnings: string[] = [];
      const truncated = paging ? raw.length >= count : raw.length > start + selected.length;
      if (truncated) {
        warnings.push(
          `more variables available; cursor: ${this.cursors.issue(
            {
              owner: this.identity.owner,
              session: this.identity.id,
              generation: this.identity.generation,
              action: "variables",
              object,
              stopEpoch: epoch,
              referenceRevision: revision,
            },
            start + selected.length,
          )}`,
        );
      }
      if (this.handles.overflow) warnings.push("handle limit reached; results are partial");
      return ok(this.stateValue, variables, warnings.length === 0 ? undefined : warnings);
    } catch (error) {
      if (isCancelledError(error)) return this.cancelledResult();
      return failed("error", this.stateValue, "E_PROTOCOL", [error instanceof Error ? error.message : String(error)]);
    }
  }

  async evaluate(
    frameHandle: string | undefined,
    expression: string,
    signal?: AbortSignal,
  ): Promise<DebugResult<EvaluateInfo>> {
    if (isAborted(signal)) return this.cancelledResult();
    const frame = this.resolveFrameId(frameHandle);
    if (frame === "stale") return failed("stale", this.stateValue, "E_STALE_HANDLE", ["frame handle is stale"]);
    const revision = this.handles.referenceRevision;
    try {
      const body = await this.rpcFor<{ result?: string; type?: string; variablesReference?: number }>(
        frame?.targetId,
        "evaluate",
        {
          expression,
          context: "watch",
          ...(frame?.frameId === undefined ? {} : { frameId: frame.frameId }),
        },
        requestOptions(10_000, signal),
      );
      if (!this.referenceStillValid(this.stopEpochValue, revision, undefined)) {
        return failed("stale", this.stateValue, "E_STALE_HANDLE", ["execution resumed while evaluating"]);
      }
      const reference = typeof body?.variablesReference === "number" ? body.variablesReference : 0;
      const handle = reference > 0 ? this.handles.issue("evaluate", reference, this.identity, undefined, frame?.targetId) : undefined;
      return ok(this.stateValue, {
        expressionResult: clipValue(typeof body?.result === "string" ? body.result : "", VALUE_PREVIEW_CHARS),
        ...(typeof body?.type === "string" ? { type: body.type } : {}),
        hasChildren: reference > 0,
        ...(handle === undefined ? {} : { handle }),
      });
    } catch (error) {
      if (isCancelledError(error)) {
        return failed("cancelled", this.stateValue, "E_CANCELLED", [
          "evaluation was cancelled locally; the target may still execute the expression",
        ]);
      }
      return failed("error", this.stateValue, "E_PROTOCOL", [error instanceof Error ? error.message : String(error)]);
    }
  }

  hasVisibleOutput(): boolean {
    const slice = this.output.read(this.output.startOffset, 1024);
    return slice.chunks.some((chunk) => chunk.stream !== "telemetry" && chunk.text.length > 0);
  }

  /** 等待第一条非 telemetry 输出，供 output 查询在事件到达前短暂等待。 */
  waitForOutput(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.hasVisibleOutput()) return Promise.resolve(true);
    if (isAborted(signal)) return Promise.resolve(false);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const timer = setTimeout(() => {
      cleanup();
      resolve(this.hasVisibleOutput());
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    const onOutput = (payload: { stream: OutputStream }): void => {
      if (payload.stream === "telemetry") return;
      cleanup();
      resolve(true);
    };
    const onAbort = (): void => {
      cleanup();
      resolve(false);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      this.events.off("output", onOutput);
      this.events.off("terminated", onTerminated);
      signal?.removeEventListener("abort", onAbort);
    };
    const onTerminated = (): void => {
      cleanup();
      resolve(this.hasVisibleOutput());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    this.events.on("output", onOutput);
    this.events.on("terminated", onTerminated);
    return promise;
  }

  readOutput(cursor: string | undefined, limit: number): DebugResult<{ text: string; lost: boolean; truncated: boolean; nextCursor?: string }> {
    const from = cursor === undefined ? this.output.startOffset : Number(cursor);
    if (!Number.isFinite(from)) return failed("stale", this.stateValue, "E_CURSOR", ["output cursor is invalid"]);
    const slice = this.output.read(from, clamp(limit, 1, 12 * 1024));
    // telemetry 默认不送模型，保留在 ring 供 UI/诊断读取。
    const visible = slice.chunks.filter((chunk) => chunk.stream !== "telemetry");
    const text = boundText(visible.map((chunk) => `[${chunk.stream}] ${chunk.text}`).join(""), 12 * 1024).text;
    return ok(this.stateValue, {
      text,
      lost: slice.lost,
      truncated: slice.truncated,
      ...(slice.nextCursor === undefined ? {} : { nextCursor: slice.nextCursor }),
    }, slice.lost ? ["earlier output was dropped from the ring buffer"] : undefined);
  }

  snapshot(): SessionSnapshot {
    return {
      adapter: this.descriptor.id,
      sessionId: this.identity.id,
      generation: this.identity.generation,
      state: this.stateValue,
      ...(this.program === undefined ? {} : { program: this.program }),
      ...(this.stopReason === undefined ? {} : { stopReason: this.stopReason }),
      ...(this.location === undefined ? {} : { location: this.location }),
      threads: this.threadList(),
      capabilities: Object.entries(this.capabilities).filter(([, value]) => value === true).map(([key]) => key),
      ...(this.sourceChanged ? { sourceChanged: true } : {}),
      ...(this.lastEvent === undefined ? {} : { lastEvent: this.lastEvent }),
    };
  }

  private rpc<T = unknown>(command: string, args?: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    return this.rootClient.request<T>(command, args, options);
  }

  private rpcFor<T = unknown>(
    targetId: string | undefined,
    command: string,
    args?: unknown,
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (targetId !== undefined) {
      const target = this.children.get(targetId);
      if (target === undefined) throw new ProtocolError("E_DISPOSED", `child target ${targetId} is gone`);
      return target.client.request<T>(command, args, options);
    }
    return this.rootClient.request<T>(command, args, options);
  }

  private onStartDebuggingRequest(request: { arguments?: unknown }): Record<string, never> {
    if (this.descriptor.id !== "node") throw new Error("startDebugging is not supported for this adapter");
    const args = isObject(request.arguments) ? request.arguments : {};
    const configuration = isObject(args.configuration) ? args.configuration : {};
    if (typeof configuration.type !== "string" || !configuration.type.startsWith("pwa-")) {
      throw new Error("startDebugging configuration is not a pwa-node target");
    }
    if (!this.isControlAvailable()) throw new Error("debug session is terminating");
    if (this.children.size + this.pendingChildren.size >= 4) throw new Error("child target limit is 4");
    const targetId =
      typeof configuration.__pendingTargetId === "string" && configuration.__pendingTargetId.length > 0
        ? configuration.__pendingTargetId
        : `child-${++this.nextChildId}`;
    if (this.children.has(targetId) || this.pendingChildren.has(targetId)) {
      throw new Error(`child target ${targetId} is already active`);
    }
    const name = typeof configuration.name === "string" ? configuration.name : targetId;
    const controller = new AbortController();
    const pending: PendingChild = { id: targetId, controller, promise: Promise.resolve() };
    this.pendingChildren.set(targetId, pending);
    pending.promise = this.startChild(configuration, args.request === "attach" ? "attach" : "launch", targetId, name, controller.signal)
      .catch((error) => {
        if (this.stateValue !== "terminating") {
          this.lastEvent = `child session failed: ${error instanceof Error ? error.message : String(error)}`;
        }
      })
      .finally(() => {
        if (this.pendingChildren.get(targetId) === pending) this.pendingChildren.delete(targetId);
      });
    return {};
  }

  private async startChild(
    configuration: Record<string, unknown>,
    mode: "launch" | "attach",
    targetId: string,
    name: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.endpoint === undefined) throw new Error("child session requires a TCP adapter endpoint");
    let child: DapClient | undefined;
    let registered = false;
    let promoted = false;
    let detachListeners: (() => void) | undefined;
    let offInitialized: (() => void) | undefined;
    try {
      const socket = await connectLoopback(this.endpoint.port, 5_000, this.endpoint.host, signal);
      if (isAborted(signal)) {
        socket.end();
        socket.destroy();
        throw new Error("child session cancelled");
      }
      child = new DapClient(streamsTransport(socket, socket, () => {
        socket.end();
        socket.destroy();
      }));
      child.registerReverseHandler("startDebugging", (request) => this.onStartDebuggingRequest(request));
      const initialized = Promise.withResolvers<void>();
      let sawInitialized = false;
      offInitialized = child.onEvent((event) => {
        if (event.event !== "initialized" || sawInitialized) return;
        sawInitialized = true;
        initialized.resolve();
      });
      await child.request("initialize", {
        clientID: "pi-dap",
        clientName: "pi-dap",
        adapterID: this.descriptor.id,
        linesStartAt1: true,
        columnsStartAt1: true,
        pathFormat: "path",
        supportsVariableType: true,
        supportsVariablePaging: true,
        supportsInvalidatedEvent: true,
        supportsRunInTerminalRequest: false,
        supportsStartDebuggingRequest: true,
      }, { timeoutMs: 10_000, signal });
      if (isAborted(signal) || !this.isControlAvailable()) {
        throw new Error("child session cancelled");
      }
      const promote = !this.rootPromoted && this.rootClient === this.client && this.descriptor.id === "node";
      if (promote) {
        this.rootClient = child;
        this.rootPromoted = true;
        promoted = true;
        const offEvent = child.onEvent((event) => this.onEvent(event.event, event.body));
        const offClose = child.onClose((error) => this.onTransportClose(error));
        detachListeners = () => {
          offEvent();
          offClose();
        };
      } else {
        const target: ChildTarget = {
          id: targetId,
          name,
          client: child,
          state: "running",
          allThreadsStopped: false,
          threads: new Map(),
        };
        this.children.set(targetId, target);
        registered = true;
        const offEvent = child.onEvent((event) => this.onEvent(event.event, event.body, targetId));
        const offClose = child.onClose((error) => this.onChildTransportClose(targetId, error));
        detachListeners = () => {
          offEvent();
          offClose();
        };
      }
      const childConfiguration = { ...this.startArguments, ...configuration };
      const launch = child.request(mode, childConfiguration, { timeoutMs: this.startupTimeoutMs, signal });
      let launchError: unknown;
      const launchSettled = launch.then(
        () => undefined,
        (error: unknown) => {
          launchError = error;
        },
      );
      const outcome = await Promise.race([
        initialized.promise.then(() => "initialized" as const),
        launchSettled.then(() => (launchError !== undefined ? ("launch-failed" as const) : new Promise<never>(() => undefined))),
        delay(5_000).then(() => "timeout" as const),
        waitForAbort(signal).then(() => "abort" as const),
      ]);
      if (outcome === "launch-failed") throw launchError;
      if (outcome === "abort" || isAborted(signal) || !this.isControlAvailable()) {
        throw new Error("child session cancelled");
      }
      await child.request("setExceptionBreakpoints", { filters: [] }, { timeoutMs: 10_000, signal });
      if (isAborted(signal) || !this.isControlAvailable()) {
        throw new Error("child session cancelled");
      }
      for (const path of this.breakpoints.files()) {
        await child.request(
          "setBreakpoints",
          {
            source: { path: this.pathMapping?.toRemote(path) ?? path },
            breakpoints: this.breakpoints.lines(path).map((line) => ({ line })),
            sourceModified: false,
          },
          { timeoutMs: 10_000, signal },
        );
        if (isAborted(signal) || !this.isControlAvailable()) {
          throw new Error("child session cancelled");
        }
      }
      if (this.capabilities["supportsConfigurationDoneRequest"] === true) {
        await child.request("configurationDone", {}, { timeoutMs: 10_000, signal });
      }
      await launchSettled;
      if (launchError !== undefined) throw launchError;
      if (isAborted(signal) || !this.isControlAvailable()) {
        throw new Error("child session cancelled");
      }
      offInitialized();
      offInitialized = undefined;
      child = undefined;
    } catch (error) {
      if (child !== undefined) {
        detachListeners?.();
        if (registered && this.children.get(targetId)?.client === child) this.children.delete(targetId);
        if (promoted && this.rootClient === child) {
          this.rootClient = this.client;
          this.rootPromoted = false;
        }
        child.dispose();
      }
      throw error;
    } finally {
      offInitialized?.();
    }
  }

  // ------------------------------------------------------------------ cleanup

  /** cleanup_failed 后的显式有限重试；身份仍由调用方复核。 */
  retryCleanup(reason: string): Promise<CleanupResult> {
    if (this.stateValue !== "cleanup_failed") return this.requestCleanup(reason);
    this.cleanupPromise = undefined;
    return this.requestCleanup(reason);
  }

  requestCleanup(reason: string): Promise<CleanupResult> {
    if (this.cleanupPromise !== undefined) return this.cleanupPromise;
    this.transition("terminating");
    this.cleanupPromise = this.runCleanup(reason).then((result) => {
      this.events.emit("cleanup", result);
      return result;
    });
    return this.cleanupPromise;
  }

  private async runCleanup(reason: string): Promise<CleanupResult> {
    const residual: string[] = [];
    let adapterReleased = true;
    let target: CleanupResult["target"] = this.externalTarget ? "detached" : "unknown";
    this.handles.invalidate();
    this.cursors.clearSession(this.identity.id);

    const pending = [...this.pendingChildren.values()];
    for (const entry of pending) entry.controller.abort();
    await Promise.allSettled(pending.map((entry) => entry.promise));

    const terminateDebuggee = !this.externalTarget;
    const disconnect = async (client: DapClient, label: string): Promise<void> => {
      if (this.externalTarget && client.isClosed) {
        const prior = this.detachFailures.get(label);
        if (prior !== undefined) residual.push(prior);
        return;
      }
      try {
        await client.request("disconnect", { terminateDebuggee }, { timeoutMs: 2_000 });
        if (this.externalTarget) this.detachFailures.delete(label);
      } catch (error) {
        if (this.externalTarget) {
          const message = `${label} disconnect failed: ${error instanceof Error ? error.message : String(error)}`;
          this.detachFailures.set(label, message);
          residual.push(message);
        }
      }
    };
    if (!this.externalTarget && this.capabilities["supportsTerminateRequest"] === true) {
      await this.client.request("terminate", { restart: false }, { timeoutMs: 2_000 }).catch(() => undefined);
    }

    for (const [targetId, target] of this.children) {
      await disconnect(target.client, `child target ${targetId}`);
      target.client.dispose();
      this.children.delete(targetId);
    }
    if (this.rootClient !== this.client) {
      await disconnect(this.rootClient, "root target");
      this.rootClient.dispose();
    }
    let detachConfirmed = true;
    if (this.externalTarget) {
      await disconnect(this.client, "external target");
      this.client.dispose();
      adapterReleased = await this.releaseProcessHandle(residual);
      detachConfirmed = this.detachFailures.size === 0;
      if (!detachConfirmed) target = "unknown";
      for (const message of this.detachFailures.values()) {
        if (!residual.includes(message)) residual.push(message);
      }
    } else {
      await this.client.request("disconnect", { terminateDebuggee: true }, { timeoutMs: 2_000 }).catch(() => undefined);
      this.client.dispose();
      if (this.processHandle !== undefined) {
        adapterReleased = await this.releaseProcessHandle(residual);
        target = this.processHandle.isGroupAlive() ? "failed" : "exited";
      } else {
        target = "unknown";
      }
    }

    if (!adapterReleased || (target === "failed" && !this.externalTarget) || (this.externalTarget && !detachConfirmed)) {
      this.transition("cleanup_failed");
      const result: CleanupResult = {
        session: "released",
        adapter: adapterReleased ? "released" : "failed",
        target,
        residual,
      };
      if (residual.length === 0) residual.push(`cleanup incomplete (${reason})`);
      return result;
    }
    this.transition("terminated");
    return { session: "released", adapter: "released", target, residual };
  }

  private async releaseProcessHandle(residual: string[]): Promise<boolean> {
    if (this.processHandle === undefined) return true;
    await this.processHandle.waitExit(1_000);
    if (!this.processHandle.isGroupAlive()) return true;
    // adapter 退出不代表同一自有进程组内的目标已退出；仍按同一预算回收。
    const result = await terminateProcessGroup(this.processHandle, { termTimeoutMs: 2_000, killTimeoutMs: 2_000 });
    let clean = result.clean;
    if (!clean) {
      // 子进程退出事件可能晚于信号回收，给父进程一次有限的 reaper 窗口。
      await delay(200);
      clean = !this.processHandle.isGroupAlive();
    }
    if (!clean) {
      residual.push(`adapter process group ${this.processHandle.pid} is still alive`);
      return false;
    }
    return true;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.pendingChildren.values()) entry.controller.abort();
    this.client.dispose();
    this.events.removeAllListeners();
  }

  // ------------------------------------------------------------------- events

  private onEvent(name: string, body: unknown, targetId?: string): void {
    if (targetId !== undefined) {
      this.handleChildEvent(targetId, name, body);
      return;
    }
    if (this.stateValue === "terminating" || this.stateValue === "terminated") {
      if (name !== "terminated" && name !== "exited" && name !== "output") return;
    }
    this.lastEvent = name;
    this.eventSeq += 1;
    const record = isObject(body) ? body : {};
    switch (name) {
      case "initialized":
        this.events.emit("initialized");
        return;
      case "stopped": {
        this.markStoppedSeq();
        this.stopEpochValue += 1;
        this.handles.beginStop(this.stopEpochValue);
        this.stopReason = typeof record.reason === "string" ? record.reason : "unknown";
        this.stopThreadId = typeof record.threadId === "number" ? record.threadId : undefined;
        this.allThreadsStopped = record.allThreadsStopped === true;
        this.location = undefined;
        this.transition("stopped");
        this.markThreadsStopped();
        this.events.emit("stopped", {
          reason: this.stopReason,
          ...(this.stopThreadId === undefined ? {} : { threadId: this.stopThreadId }),
          allThreadsStopped: this.allThreadsStopped,
        });
        void this.refreshTopLocation();
        void this.hashSourceIfKnown();
        return;
      }
      case "continued":
        this.targetStopped.set("", false);
        this.handles.invalidate();
        this.stopReason = undefined;
        this.stopThreadId = undefined;
        this.location = undefined;
        this.markThreadsRunning();
        this.refreshAggregateState();
        this.events.emit("continued");
        return;
      case "thread": {
        if (typeof record.threadId === "number" && typeof record.reason === "string") {
          if (record.reason === "exited") {
            this.removeThread(record.threadId);
            return;
          }
          const existing = this.threads.get(record.threadId);
          const stopped = record.reason === "started" ? (this.stateValue === "stopped" ? "stopped" : "running") : this.stateValue === "stopped" ? "stopped" : "running";
          this.threads.set(record.threadId, {
            id: record.threadId,
            name: existing?.name ?? `thread ${record.threadId}`,
            stopped,
          });
        }
        return;
      }
      case "breakpoint":
        if (typeof record.breakpoint === "object" && record.breakpoint !== null) {
          this.updateConfirmedFromEvent(record.reason, record.breakpoint);
        }
        this.events.emit("breakpoint", { reason: typeof record.reason === "string" ? record.reason : "changed" });
        return;
      case "output": {
        const stream = normalizeStream(record.category);
        const text = sanitizeOutput(typeof record.output === "string" ? record.output : "");
        if (text.length > 0) {
          this.output.append(stream, text);
          this.events.emit("output", { stream, text });
        }
        return;
      }
      case "invalidated":
        this.handles.invalidate();
        return;
      case "capabilities":
        this.capabilities = { ...this.capabilities, ...readCapabilities(record) };
        return;
      case "exited":
        this.events.emit("exited", typeof record.exitCode === "number" ? { exitCode: record.exitCode } : {});
        return;
      case "terminated":
        this.events.emit("terminated");
        void this.requestCleanup("target terminated");
        return;
      default:
        return;
    }
  }

  private handleChildEvent(targetId: string, name: string, body: unknown): void {
    const target = this.children.get(targetId);
    if (target === undefined) return;
    const record = isObject(body) ? body : {};
    this.lastEvent = name;
    this.eventSeq += 1;
    if (name === "initialized") {
      return;
    }
    if (name === "stopped") {
      this.markStoppedSeq(targetId);
      target.state = "stopped";
      target.stopReason = typeof record.reason === "string" ? record.reason : "unknown";
      if (typeof record.threadId === "number") target.stopThreadId = record.threadId;
      else delete target.stopThreadId;
      target.allThreadsStopped = record.allThreadsStopped === true;
      delete target.location;
      this.stopEpochValue += 1;
      this.handles.beginStop(this.stopEpochValue);
      this.transition("stopped");
      this.events.emit("stopped", {
        reason: target.stopReason,
        ...(target.stopThreadId === undefined ? {} : { threadId: target.stopThreadId }),
        allThreadsStopped: target.allThreadsStopped,
        targetId,
      });
      void this.refreshChildLocation(target);
      return;
    }
    if (name === "continued") {
      this.targetStopped.set(targetId, false);
      target.state = "running";
      delete target.stopReason;
      delete target.stopThreadId;
      this.handles.invalidate();
      this.markThreadsRunning(targetId);
      this.refreshAggregateState();
      this.events.emit("continued");
      return;
    }
    if (name === "output") {
      const stream = normalizeStream(record.category);
      const text = sanitizeOutput(typeof record.output === "string" ? record.output : "");
      if (text.length > 0) this.output.append(stream, text);
      return;
    }
    if (name === "thread") {
      if (typeof record.threadId === "number" && typeof record.reason === "string") {
        if (record.reason === "exited") {
          this.removeThread(record.threadId, targetId);
          return;
        }
        const existing = target.threads.get(record.threadId);
        target.threads.set(record.threadId, {
          id: record.threadId,
          name: existing?.name ?? `thread ${record.threadId}`,
          stopped: record.reason === "started" ? (target.state === "stopped" ? "stopped" : "running") : target.state === "stopped" ? "stopped" : "running",
        });
      }
      return;
    }
    if (name === "broken" || name === "breakpoint") {
      if (isObject(record.breakpoint) && isObject(record.breakpoint.source) && typeof record.breakpoint.source.path === "string") {
        this.updateConfirmedFromEvent(record.reason, record.breakpoint);
      }
      return;
    }
    if (name === "terminated" || name === "exited") {
      this.children.delete(targetId);
      this.stoppedSeq.delete(targetId);
      this.targetStopped.delete(targetId);
      this.handles.invalidate();
      target.client.dispose();
      this.refreshAggregateState();
      return;
    }
    if (name === "invalidated") this.handles.invalidate();
  }

  private async refreshChildLocation(target: ChildTarget): Promise<void> {
    if (target.stopThreadId === undefined) return;
    const epoch = this.stopEpochValue;
    try {
      const body = await target.client.request<{ stackFrames?: unknown[] }>(
        "stackTrace",
        { threadId: target.stopThreadId, startFrame: 0, levels: 1 },
        { timeoutMs: 5_000 },
      );
      const frame = Array.isArray(body?.stackFrames) ? body.stackFrames[0] : undefined;
      if (epoch !== this.stopEpochValue || !isObject(frame)) return;
      const location = this.mapFrameLocation(frame);
      if (location !== undefined) target.location = location;
    } catch {
      // 子目标可能在读取前结束。
    }
  }

  private onChildTransportClose(targetId: string, _error: ProtocolError | undefined): void {
    const target = this.children.get(targetId);
    if (target === undefined) return;
    this.children.delete(targetId);
    this.stoppedSeq.delete(targetId);
    this.targetStopped.delete(targetId);
    this.handles.invalidate();
    target.client.dispose();
    this.refreshAggregateState();
  }

  private async refreshTopLocation(): Promise<void> {
    const epoch = this.stopEpochValue;
    const threadId = this.stopThreadId;
    if (threadId === undefined) return;
    const result = await this.stackTrace(threadId, 1);
    if (epoch !== this.stopEpochValue || result.status !== "ok") return;
    const frame = result.data?.[0];
    if (frame?.location !== undefined) this.location = frame.location;
  }

  private updateConfirmedFromEvent(reason: unknown, raw: unknown): void {
    if (!isObject(raw) || !isObject(raw.source) || typeof raw.source.path !== "string") return;
    if (typeof raw.line !== "number") return;
    const path = raw.source.path;
    const revision = this.breakpoints.currentRevision;
    const info: BreakpointInfo = {
      path,
      requestedLine: typeof raw.line === "number" ? raw.line : 0,
      actualLine: raw.line,
      verified: raw.verified === true,
    };
    this.breakpoints.confirm(path, revision, [info], "confirmed");
    void reason;
  }

  private onTransportClose(error: ProtocolError | undefined): void {
    if (this.stateValue === "terminating" || this.stateValue === "terminated") return;
    this.handles.invalidate();
    this.transition("failed");
    if (error !== undefined) this.lastEvent = `error: ${error.code}`;
    void this.requestCleanup("transport closed");
  }

  // ------------------------------------------------------------------ helpers

  private transition(next: State): void {
    this.stateValue = next;
  }

  private isAlive(): boolean {
    return this.stateValue !== "terminated" && this.stateValue !== "failed" && this.stateValue !== "cleanup_failed";
  }

  private cancelledResult<T = unknown>(): DebugResult<T> {
    return failed("cancelled", this.stateValue, "E_CANCELLED", ["operation cancelled"]);
  }

  private isControlAvailable(): boolean {
    return this.isAlive() && this.stateValue !== "terminating";
  }

  private threadList(): ThreadInfo[] {
    if (this.threadCache.length > 0) return this.threadCache.slice(0, MAX_THREAD_LIMIT);
    return [...this.threads.values()].slice(0, MAX_THREAD_LIMIT);
  }

  private defaultThreadState(threadId: number): ThreadInfo["stopped"] {
    if (this.stateValue !== "stopped") return "running";
    if (this.allThreadsStopped) return "stopped";
    if (this.stopThreadId === undefined) return "unknown";
    return threadId === this.stopThreadId ? "stopped" : "unknown";
  }

  private markThreadsStopped(): void {
    this.threadCache = [];
    for (const [id, thread] of this.threads) {
      this.threads.set(id, { ...thread, stopped: this.defaultThreadState(id) });
    }
    if (this.stopThreadId !== undefined && !this.threads.has(this.stopThreadId)) {
      this.threads.set(this.stopThreadId, {
        id: this.stopThreadId,
        name: `thread ${this.stopThreadId}`,
        stopped: "stopped",
      });
    }
  }

  private markThreadsRunning(targetId?: string): void {
    if (targetId === undefined) {
      for (const [id, thread] of this.threads) this.threads.set(id, { ...thread, stopped: "running" });
    } else {
      const target = this.children.get(targetId);
      if (target !== undefined) {
        for (const [id, thread] of target.threads) target.threads.set(id, { ...thread, stopped: "running" });
      }
    }
    this.threadCache = this.threadCache.map((thread) => {
      const mapping = this.threadDirectory.get(thread.id);
      if ((mapping?.targetId ?? undefined) !== targetId) return thread;
      return { ...thread, stopped: "running" };
    });
  }

  private selectThread(
    requested: number | undefined,
    expected: "running" | "stopped",
  ):
    | { ok: true; thread: ThreadInfo; targetId?: string; rawId: number }
    | { ok: false; code: string; message: string } {
    const entries = this.threadCache.length > 0 ? this.threadCache : [...this.threads.values()];
    if (requested !== undefined) {
      const thread = entries.find((entry) => entry.id === requested);
      if (thread === undefined) return { ok: false, code: "E_THREAD", message: `unknown thread ${requested}` };
      if (thread.stopped !== expected && thread.stopped !== "unknown") {
        return { ok: false, code: "E_THREAD_STATE", message: `thread ${requested} is ${thread.stopped}` };
      }
      const mapping = this.threadDirectory.get(requested);
      return { ok: true, thread, ...(mapping?.targetId === undefined ? {} : { targetId: mapping.targetId }), rawId: mapping?.raw ?? requested };
    }
    const candidates = entries.filter((thread) => thread.stopped === expected);
    if (candidates.length === 1) {
      const thread = candidates[0]!;
      const mapping = this.threadDirectory.get(thread.id);
      return { ok: true, thread, ...(mapping?.targetId === undefined ? {} : { targetId: mapping.targetId }), rawId: mapping?.raw ?? thread.id };
    }
    if (candidates.length === 0) {
      return { ok: false, code: "E_THREAD_REQUIRED", message: `no ${expected} thread is known; pass thread explicitly` };
    }
    return {
      ok: false,
      code: "E_THREAD_REQUIRED",
      message: `multiple ${expected} threads; pass one of ${candidates.map((thread) => thread.id).join(", ")}`,
    };
  }

  private referenceStillValid(epoch: number, revision: number, threadId: number | undefined): boolean {
    if (this.stopEpochValue !== epoch || this.handles.referenceRevision !== revision) return false;
    if (threadId !== undefined) {
      const thread = this.threads.get(threadId);
      if (thread !== undefined && thread.stopped === "running") return false;
    }
    return true;
  }

  private resolveFrameId(handle: string | undefined): { frameId?: number; targetId?: string } | undefined | "stale" {
    if (handle === undefined) return undefined;
    const resolved = this.handles.resolve(handle, this.identity, ["frame"]);
    if (!resolved.ok) return "stale";
    return {
      frameId: resolved.record.rawFrameId ?? resolved.record.rawReference,
      ...(resolved.record.targetId === undefined ? {} : { targetId: resolved.record.targetId }),
    };
  }

  private mapFrameLocation(entry: Record<string, unknown>): SourceLocation | undefined {
    const source = isObject(entry.source) ? entry.source : undefined;
    if (source === undefined || typeof source.path !== "string" || typeof entry.line !== "number") return undefined;
    return {
      path: this.pathMapping?.toLocal(source.path) ?? source.path,
      line: entry.line,
      ...(typeof entry.column === "number" ? { column: entry.column } : {}),
    };
  }

  private stopSeqFor(targetId?: string): number {
    return this.stoppedSeq.get(targetId ?? "") ?? 0;
  }

  private isTargetStopped(targetId?: string): boolean {
    return this.targetStopped.get(targetId ?? "") === true;
  }

  private markStoppedSeq(targetId?: string): void {
    const key = targetId ?? "";
    this.stoppedSeq.set(key, (this.stoppedSeq.get(key) ?? 0) + 1);
    this.targetStopped.set(key, true);
  }

  private refreshAggregateState(): void {
    if (
      this.stateValue === "terminating" ||
      this.stateValue === "terminated" ||
      this.stateValue === "failed" ||
      this.stateValue === "cleanup_failed"
    ) {
      return;
    }
    const rootStopped = this.targetStopped.get("") === true;
    const childStopped = [...this.children.values()].some(
      (child) => child.state === "stopped" || this.targetStopped.get(child.id) === true,
    );
    this.transition(rootStopped || childStopped ? "stopped" : "running");
  }

  private markTargetRunning(targetId?: string, syncThreads = true): void {
    if (targetId === undefined) {
      this.targetStopped.set("", false);
      if (syncThreads) this.markThreadsRunning();
      this.refreshAggregateState();
      return;
    }
    const target = this.children.get(targetId);
    if (target !== undefined) {
      target.state = "running";
      delete target.stopReason;
      delete target.stopThreadId;
    }
    this.targetStopped.set(targetId, false);
    if (syncThreads) this.markThreadsRunning(targetId);
    this.refreshAggregateState();
  }

  private removeThread(threadId: number, targetId?: string): void {
    if (targetId === undefined) {
      this.threads.delete(threadId);
      this.threadCache = this.threadCache.filter((thread) => thread.id !== threadId);
      this.threadDirectory.delete(threadId);
      return;
    }
    this.children.get(targetId)?.threads.delete(threadId);
    const key = `${targetId}:${threadId}`;
    const synthetic = this.syntheticThreads.get(key);
    if (synthetic === undefined) return;
    this.syntheticThreads.delete(key);
    this.threadDirectory.delete(synthetic);
    this.threadCache = this.threadCache.filter((thread) => thread.id !== synthetic);
  }

  private waitForStop(
    afterSeq: number,
    timeoutMs: number,
    targetId?: string,
    signal?: AbortSignal,
  ): Promise<boolean | undefined> {
    if (isAborted(signal)) return Promise.resolve(undefined);
    if (this.stopSeqFor(targetId) > afterSeq && this.isTargetStopped(targetId)) {
      return Promise.resolve(true);
    }
    const { promise, resolve } = Promise.withResolvers<boolean | undefined>();
    const timer = setTimeout(() => {
      cleanup();
      resolve(undefined);
    }, timeoutMs);
    timer.unref?.();
    const onStopped = (payload: { targetId?: string }): void => {
      if (payload.targetId !== targetId) return;
      cleanup();
      resolve(true);
    };
    const onTerminated = (): void => {
      cleanup();
      resolve(undefined);
    };
    const onAbort = (): void => {
      cleanup();
      resolve(undefined);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      this.events.off("stopped", onStopped);
      this.events.off("terminated", onTerminated);
      signal?.removeEventListener("abort", onAbort);
    };
    this.events.on("stopped", onStopped);
    this.events.on("terminated", onTerminated);
    signal?.addEventListener("abort", onAbort, { once: true });
    return promise;
  }

  async hashSourceIfKnown(): Promise<void> {
    if (this.location === undefined) return;
    try {
      const hash = createHash("sha256").update(await readFile(this.location.path)).digest("hex");
      if (this.sourceHash !== undefined && hash !== this.sourceHash) this.sourceChanged = true;
      this.sourceHash = hash;
    } catch {
      // 源码不可读时保持原状态，不伪造“已变更”。
    }
  }

}

function remaining(deadline: number): number {
  return Math.max(1, deadline - Date.now());
}

function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, Math.max(1, ms));
  timer.unref?.();
  return promise;
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (isAborted(signal)) return Promise.resolve();
  const { promise, resolve } = Promise.withResolvers<void>();
  signal.addEventListener("abort", () => resolve(), { once: true });
  return promise;
}

function requestOptions(timeoutMs: number, signal?: AbortSignal): { timeoutMs: number; signal?: AbortSignal } {
  return signal === undefined ? { timeoutMs } : { timeoutMs, signal };
}

function isCancelledError(error: unknown): boolean {
  if (error instanceof ProtocolError && error.code === "E_CANCELLED") return true;
  return error instanceof Error && error.name === "AbortError";
}

async function settle<T>(promise: Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: Error }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error : new Error(String(error)) };
  }
}

function readCapabilities(value: unknown): Record<string, boolean> {
  if (!isObject(value)) return {};
  const result: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value)) if (typeof entry === "boolean") result[key] = entry;
  return result;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function normalizeStream(category: unknown): OutputStream {
  if (category === "stderr") return "stderr";
  if (category === "console") return "console";
  if (category === "telemetry") return "telemetry";
  return "stdout";
}

function sanitizeOutput(text: string): string {
  // 清理 ANSI/CSI/OSC/DCS 控制序列与孤立控制字符。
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
