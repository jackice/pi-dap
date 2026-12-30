import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { adapterFor, detectAdapter, normalizeAdapterId, type AdapterDescriptor, type AdapterId, type PathRule } from "../adapters/registry.js";
import type { AdapterResolver, ResolvedAdapter } from "../adapters/resolve.js";
import { establishConnection, type EstablishedConnection } from "../adapters/transport.js";
import { readLoopbackListeners, readProcessIdentity, terminateProcessGroup, type ManagedProcess } from "../platform/process.js";
import { isAborted, linkAbortSignals } from "../platform/abort.js";
import {
  startJdtls,
  type JdtlsDisposeResult,
  type JdtlsOptions,
  type JdtlsResult,
  type JdtlsSession,
} from "../platform/jdtls.js";
import { connectLoopback } from "../platform/socket.js";
import { DapClient, streamsTransport } from "../protocol/client.js";
import {
  MAX_STARTUP_TIMEOUT_MS,
  type AttachProfile,
  type DapConfig,
  type LaunchProfile,
  type Profile,
} from "../config.js";
import { canonicalize, compilePathMappings, displayPath, isInside, type CompiledPathMapping } from "./paths.js";
import { DebugPolicy, identityKey, matchesPreauthorization } from "./policy.js";
import { DebugSession, type CleanupResult } from "./session.js";
import type { DebugToolInput } from "./actions.js";
import type { DebugResult, SessionSnapshot, State } from "./types.js";
import { failed, ok } from "./types.js";

export interface ServiceOptions {
  owner: string;
  root: string;
  agentDir: string;
  trusted: boolean;
  config: DapConfig;
  resolver: AdapterResolver;
  policy: DebugPolicy;
  /** 宿主桥接许可检查；缺少桥接时返回 false。 */
  checkPermission?: (scopeId: string) => boolean;
  generationStart?: number;
  /** 测试/宿主注入点：替换会话构造，不改变业务行为。 */
  createSession?: (options: ConstructorParameters<typeof DebugSession>[0]) => DebugSession;
  /** 测试/宿主注入点：替换 JDT LS 启动。 */
  startJdtls?: (options: JdtlsOptions) => Promise<JdtlsResult>;
}

export interface Residue {
  sessionId: string;
  adapter: string;
  state: State;
  result: CleanupResult;
}

interface ActiveSession {
  session: DebugSession;
  adapter: ResolvedAdapter;
  generation: number;
  lastActivity: number;
  jdtlsDispose?: () => Promise<JdtlsDisposeResult>;
}

const MAX_ARGS = 64;
const MAX_ARGS_BYTES = 8 * 1024;
const MAX_EXPRESSION_BYTES = 1024;
const MAX_CWD_BYTES = 4096;
const IDLE_CHECK_MS = 30_000;

export class DebugService {
  private readonly options: ServiceOptions;
  private active: ActiveSession | undefined;
  private cleanupTask: Promise<DebugResult<CleanupResult>> | undefined;
  private starting = false;
  private startTask: Promise<unknown> | undefined;
  private residueValue: Residue | undefined;
  private residueSession: DebugSession | undefined;
  private residueProcess: ManagedProcess | undefined;
  private residueJdtlsDispose: (() => Promise<JdtlsDisposeResult>) | undefined;
  private startController: AbortController | undefined;
  private disposed = false;
  private generationValue: number;
  private idleTimer: NodeJS.Timeout | undefined;

  constructor(options: ServiceOptions) {
    this.options = options;
    this.generationValue = options.generationStart ?? 0;
  }

  get residue(): Residue | undefined {
    return this.residueValue;
  }

  get pendingExternalDetach(): { sessionId: string; adapter: string } | undefined {
    const residue = this.residueValue;
    if (residue === undefined || this.residueSession?.externalTarget !== true) return undefined;
    if (residue.result.adapter !== "released" || residue.result.target !== "unknown") return undefined;
    return { sessionId: residue.sessionId, adapter: residue.adapter };
  }

  get session(): DebugSession | undefined {
    return this.active?.session;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get generation(): number {
    return this.generationValue;
  }

  async launch(input: DebugToolInput, signal?: AbortSignal): Promise<DebugResult<SessionSnapshot>> {
    if (isAborted(signal)) return this.cancelledResult();
    const blocked = this.startBlocked();
    if (blocked !== undefined) return blocked;
    const controller = new AbortController();
    const linked = linkAbortSignals(signal, controller.signal);
    this.startController = controller;
    this.starting = true;
    const task = this.launchInternal(input, linked.signal);
    this.startTask = task;
    try {
      return await task;
    } finally {
      linked.dispose();
      this.starting = false;
      if (this.startController === controller) this.startController = undefined;
      if (this.startTask === task) this.startTask = undefined;
    }
  }

  private async launchInternal(input: DebugToolInput, signal?: AbortSignal): Promise<DebugResult<SessionSnapshot>> {
    if (isAborted(signal)) return this.cancelledResult();
    const access = this.accessBlocked();
    if (access !== undefined) return access;
    const profileEntry = input.profile === undefined ? undefined : this.options.config.profiles?.[input.profile];
    const profile = profileEntry?.request === "launch" ? profileEntry : undefined;
    const adapterId = this.selectAdapter(input.adapter, profile?.adapter, input.program ?? profile?.program);
    if (adapterId === "java") return this.launchJava(input, profile, signal);
    if (adapterId === undefined) {
      return failed("unsupported", this.state(), "E_ADAPTER", ["cannot determine a debug adapter; pass adapter or program"]);
    }
    const cwdResult = await this.resolveCwd(input.cwd ?? profile?.cwd);
    if (!cwdResult.ok) return failed("denied", this.state(), cwdResult.code, [cwdResult.message]);

    const programRaw = input.program ?? profile?.program;
    if (programRaw === undefined) return failed("error", this.state(), "E_INPUT", ["program or launch profile is required"]);
    const program = await this.resolveProgram(programRaw, cwdResult.cwd, adapterId === "go");
    if (program === undefined) {
      return failed("denied", this.state(), "E_PROGRAM", ["program must be an existing file inside the workspace"]);
    }
    const args = input.args ?? profile?.args ?? [];
    if (args.length > MAX_ARGS) return failed("error", this.state(), "E_INPUT", [`at most ${MAX_ARGS} arguments are allowed`]);
    if (Buffer.byteLength(args.join("\0"), "utf8") > MAX_ARGS_BYTES) {
      return failed("error", this.state(), "E_INPUT", [`arguments exceed ${MAX_ARGS_BYTES} bytes`]);
    }

    const mapping = await this.prepareMapping(profile);
    if (!mapping.ok) return failed("denied", this.state(), mapping.code, [mapping.message]);
    const breakpoints = await this.resolveBreakpoints(input.breakpoints);
    if (!breakpoints.ok) return failed(breakpoints.status, this.state(), breakpoints.code, [breakpoints.message]);

    const resolved = await this.options.resolver.resolve(adapterId);
    if (resolved === undefined || resolved.command.length === 0) {
      return failed("unavailable", this.state(), "E_ADAPTER", [`no ${adapterId} debug adapter found in configuration or PATH`]);
    }

    const accessBeforeSpawn = this.accessBlocked();
    if (accessBeforeSpawn !== undefined) return accessBeforeSpawn;
    if (isAborted(signal)) return this.cancelledResult();
    const descriptor = adapterFor(adapterId);
    const generation = ++this.generationValue;
    const identity = { owner: this.options.owner, id: randomUUID(), generation, root: this.options.root };
    const adapterEnv = this.options.config.adapters?.[adapterId]?.env;
    const connection = await establishConnection(resolved, {
      cwd: cwdResult.cwd,
      ...(adapterEnv === undefined ? {} : { env: adapterEnv }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!connection.ok) return this.connectionFailure(connection, adapterId);
    const session = this.createSession(identity, resolved, descriptor, connection.connection);
    const preHandshake = this.accessBlocked();
    if (preHandshake !== undefined || isAborted(signal)) {
      const cleanup = await this.finishSession(session);
      if (cleanup !== undefined) return failed("error", cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
      return preHandshake ?? this.cancelledResult();
    }
    const handshake = await session.startLaunch(
      {
        program,
        args,
        cwd: cwdResult.cwd,
        stopOnEntry: true,
        breakpoints: breakpoints.map,
        ...(mapping.rules === undefined ? {} : { pathRules: mapping.rules }),
      },
      mapping.mapping,
      signal,
    );
    if (handshake.status !== "ok") {
      const cleanup = await this.finishSession(session);
      return cleanup === undefined ? handshake : failed(handshake.status, cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
    }
    const postHandshake = this.accessBlocked();
    if (postHandshake !== undefined || isAborted(signal)) {
      const cleanup = await this.finishSession(session);
      if (cleanup !== undefined) return failed("error", cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
      return postHandshake ?? this.cancelledResult();
    }
    this.install(session, resolved, generation);
    return handshake;
  }

  private async launchJava(
    input: DebugToolInput,
    profile: LaunchProfile | undefined,
    signal?: AbortSignal,
  ): Promise<DebugResult<SessionSnapshot>> {
    if (isAborted(signal)) return this.cancelledResult();
    if (this.options.config.java?.jdtlsHome === undefined || this.options.config.java?.javaDebugPlugin === undefined) {
      return failed("unavailable", this.state(), "E_JDTLS", ["java.jdtlsHome and java.javaDebugPlugin must be configured"]);
    }
    const mainClass = profile?.mainClass;
    if (mainClass === undefined) {
      return failed("denied", this.state(), "E_INPUT", ["java launch requires a profile with mainClass"]);
    }
    const cwdResult = await this.resolveCwd(input.cwd ?? profile?.cwd);
    if (!cwdResult.ok) return failed("denied", this.state(), cwdResult.code, [cwdResult.message]);
    const classPaths: string[] = (profile?.classPaths ?? []).map((entry: string) => (entry.startsWith("/") ? entry : join(this.options.root, entry)));
    const sourcePaths: string[] = (profile?.sourcePaths ?? []).map((entry: string) => (entry.startsWith("/") ? entry : join(this.options.root, entry)));
    const mapping = await this.prepareMapping(profile);
    if (!mapping.ok) return failed("denied", this.state(), mapping.code, [mapping.message]);
    const breakpoints = await this.resolveBreakpoints(input.breakpoints);
    if (!breakpoints.ok) return failed(breakpoints.status, this.state(), breakpoints.code, [breakpoints.message]);
    const accessBeforeJdtls = this.accessBlocked();
    if (accessBeforeJdtls !== undefined) return accessBeforeJdtls;
    const jdtls = await (this.options.startJdtls ?? startJdtls)({
      root: this.options.root,
      agentDir: this.options.agentDir,
      config: this.options.config.java,
      ...(this.options.config.startupTimeoutMs === undefined ? {} : { timeoutMs: this.options.config.startupTimeoutMs }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!jdtls.ok) {
      if (jdtls.code === "E_CANCELLED") return this.cancelledResult();
      if (jdtls.code === "E_CLEANUP_FAILED") {
        return jdtls.process === undefined
          ? failed("error", "cleanup_failed", "E_CLEANUP_FAILED", [jdtls.message])
          : this.recordProcessResidue("java", jdtls.process, jdtls.message);
      }
      return failed("unavailable", this.state(), jdtls.code, [jdtls.message]);
    }
    if (isAborted(signal)) {
      const cleanupFailure = await this.disposeJdtlsSession(jdtls.session);
      if (cleanupFailure !== undefined) return cleanupFailure;
      return this.cancelledResult();
    }
    const accessAfterJdtls = this.accessBlocked();
    if (accessAfterJdtls !== undefined) {
      const cleanupFailure = await this.disposeJdtlsSession(jdtls.session);
      if (cleanupFailure !== undefined) return cleanupFailure;
      return accessAfterJdtls;
    }
    const generation = ++this.generationValue;
    const identity = { owner: this.options.owner, id: randomUUID(), generation, root: this.options.root };
    let socket;
    try {
      socket = await connectLoopback(jdtls.session.port, 5_000, "127.0.0.1", signal);
    } catch (error) {
      const cleanupFailure = await this.disposeJdtlsSession(jdtls.session);
      if (cleanupFailure !== undefined) return cleanupFailure;
      if (isAborted(signal)) return this.cancelledResult();
      return failed("unavailable", this.state(), "E_JDTLS", [error instanceof Error ? error.message : String(error)]);
    }
    const client = new DapClient(
      streamsTransport(socket, socket, () => {
        socket.end();
        socket.destroy();
      }),
    );
    const resolved: ResolvedAdapter = { id: "java", command: [], source: "config" };
    const descriptor = adapterFor("java");
    const session = this.createSession(identity, resolved, descriptor, {
      client,
      endpoint: { host: "127.0.0.1", port: jdtls.session.port },
      descriptor,
      ...(jdtls.session.process === undefined ? {} : { process: jdtls.session.process }),
    });
    const handshake = await session.startLaunch(
      {
        program: mainClass,
        args: input.args ?? profile?.args ?? [],
        cwd: cwdResult.cwd,
        stopOnEntry: true,
        breakpoints: breakpoints.map,
        ...(mapping.rules === undefined ? {} : { pathRules: mapping.rules }),
        java: {
          mainClass,
          ...(classPaths.length === 0 ? {} : { classPaths }),
          ...(sourcePaths.length === 0 ? {} : { sourcePaths }),
          ...(profile?.modulePaths === undefined ? {} : { modulePaths: profile.modulePaths }),
        },
      },
      mapping.mapping,
      signal,
    );
    if (handshake.status !== "ok") {
      const cleanup = await this.finishSession(session, jdtls.session.dispose);
      return cleanup === undefined ? handshake : failed(handshake.status, cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
    }
    const postHandshake = this.accessBlocked();
    if (postHandshake !== undefined || isAborted(signal)) {
      const cleanup = await this.finishSession(session, jdtls.session.dispose);
      if (cleanup !== undefined) return failed("error", cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
      return postHandshake ?? this.cancelledResult();
    }
    this.install(session, resolved, generation, jdtls.session.dispose);
    return handshake;
  }

  async attach(
    input: DebugToolInput,
    approval: { mode: "interactive" } | { mode: "preauthorized" } | undefined,
    signal?: AbortSignal,
  ): Promise<DebugResult<SessionSnapshot>> {
    if (isAborted(signal)) return this.cancelledResult();
    const blocked = this.startBlocked();
    if (blocked !== undefined) return blocked;
    const controller = new AbortController();
    const linked = linkAbortSignals(signal, controller.signal);
    this.startController = controller;
    this.starting = true;
    const task = this.attachInternal(input, approval, linked.signal);
    this.startTask = task;
    try {
      return await task;
    } finally {
      linked.dispose();
      this.starting = false;
      if (this.startController === controller) this.startController = undefined;
      if (this.startTask === task) this.startTask = undefined;
    }
  }

  private async attachInternal(
    input: DebugToolInput,
    approval: { mode: "interactive" } | { mode: "preauthorized" } | undefined,
    signal?: AbortSignal,
  ): Promise<DebugResult<SessionSnapshot>> {
    if (isAborted(signal)) return this.cancelledResult();
    const access = this.accessBlocked();
    if (access !== undefined) return access;
    const profileName = input.profile;
    if (profileName === undefined) return failed("error", this.state(), "E_INPUT", ["attach requires an approved profile"]);
    const profile = this.options.config.profiles?.[profileName];
    if (profile === undefined || profile.request !== "attach") {
      return failed("denied", this.state(), "E_AUTH_REQUIRED", ["attach profile is not configured"]);
    }
    const pidMode = profile.pid !== undefined;
    if (pidMode) {
      if (profile.adapter !== "go" && profile.adapter !== "rust") {
        return failed("unsupported", this.state(), "E_UNSUPPORTED", [`${profile.adapter} PID attach is not implemented`]);
      }
      if (profile.targetIdentity === undefined || profile.targetIdentity.pid !== profile.pid || profile.connectionRef === undefined) {
        return failed("denied", this.state(), "E_AUTH_REQUIRED", [
          "PID attach requires targetIdentity matching pid and connectionRef",
        ]);
      }
    } else {
      if (profile.adapter !== "python" && profile.adapter !== "node" && profile.adapter !== "java") {
        return failed("unsupported", this.state(), "E_UNSUPPORTED", [`${profile.adapter} endpoint attach is not implemented`]);
      }
      if (input.adapter !== undefined && normalizeAdapterId(input.adapter) !== profile.adapter) {
        return failed("error", this.state(), "E_INPUT", ["adapter must match the attach profile"]);
      }
      if (profile.host !== "127.0.0.1" && profile.host !== "localhost" && profile.host !== "::1") {
        return failed("denied", this.state(), "E_AUTH_REQUIRED", ["attach endpoint must be loopback"]);
      }
      if (profile.targetIdentity === undefined || profile.connectionRef === undefined) {
        return failed("denied", this.state(), "E_AUTH_REQUIRED", ["controlled attach requires targetIdentity and connectionRef"]);
      }
      if (profile.listen !== true && profile.listenerIdentity === undefined) {
        return failed("denied", this.state(), "E_AUTH_REQUIRED", ["external attach requires listenerIdentity"]);
      }
    }
    const authorized = await this.authorizeAttach(profileName, profile, approval);
    if (!authorized.ok) return failed("denied", this.state(), authorized.code, [authorized.message]);
    const targetCheck = await this.verifyAttachIdentity(profile);
    if (!targetCheck.ok) return failed("denied", this.state(), targetCheck.code, [targetCheck.message]);

    const mapping = await this.prepareMapping(profile);
    if (!mapping.ok) return failed("denied", this.state(), mapping.code, [mapping.message]);
    const breakpoints = await this.resolveBreakpoints(input.breakpoints);
    if (!breakpoints.ok) return failed(breakpoints.status, this.state(), breakpoints.code, [breakpoints.message]);
    const cwdResult = await this.resolveCwd(undefined);
    if (!cwdResult.ok) return failed("denied", this.state(), cwdResult.code, [cwdResult.message]);

    if (profile.adapter === "java") {
      return this.attachJava(profile, profileName, breakpoints.map, mapping.rules, mapping.mapping, signal);
    }
    const resolved = await this.options.resolver.resolve(profile.adapter);
    if (resolved === undefined || resolved.command.length === 0) {
      return failed("unavailable", this.state(), "E_ADAPTER", [`no ${profile.adapter} debug adapter found`]);
    }
    const descriptor = adapterFor(profile.adapter);
    if (descriptor.attachArguments === undefined) {
      return failed("unsupported", this.state(), "E_UNSUPPORTED", [`${profile.adapter} adapter does not support attach`]);
    }
    const accessBeforeSpawn = this.accessBlocked();
    if (accessBeforeSpawn !== undefined) return accessBeforeSpawn;
    if (isAborted(signal)) return this.cancelledResult();
    const generation = ++this.generationValue;
    const identity = { owner: this.options.owner, id: randomUUID(), generation, root: this.options.root };
    const adapterEnv = this.options.config.adapters?.[profile.adapter]?.env;
    const connection = await establishConnection(resolved, {
      cwd: cwdResult.cwd,
      ...(adapterEnv === undefined ? {} : { env: adapterEnv }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!connection.ok) return this.connectionFailure(connection, profile.adapter);
    const session = this.createSession(identity, resolved, descriptor, connection.connection, true);
    const preHandshake = this.accessBlocked();
    if (preHandshake !== undefined || isAborted(signal)) {
      const cleanup = await this.finishSession(session);
      if (cleanup !== undefined) return failed("error", cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
      return preHandshake ?? this.cancelledResult();
    }
    const attachArgs = descriptor.attachArguments({
      host: profile.host ?? "127.0.0.1",
      port: profile.port ?? 0,
      pathMappings: mapping.rules ?? [],
      cwd: cwdResult.cwd,
      ...(profile.pid === undefined ? {} : { pid: profile.pid }),
      ...(profile.listen === true ? { listen: true } : {}),
    });
    const handshake = await session.startAttach(
      { cwd: cwdResult.cwd, breakpoints: breakpoints.map },
      attachArgs,
      mapping.mapping,
      signal,
    );
    if (handshake.status !== "ok") {
      const cleanup = await this.finishSession(session);
      return cleanup === undefined ? handshake : failed(handshake.status, cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
    }
    const postHandshake = this.accessBlocked();
    if (postHandshake !== undefined || isAborted(signal)) {
      const cleanup = await this.finishSession(session);
      if (cleanup !== undefined) return failed("error", cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
      return postHandshake ?? this.cancelledResult();
    }
    this.install(session, resolved, generation);
    const snapshot = session.snapshot();
    return ok(snapshot.state, snapshot, [`attached to ${profileName} (${profile.connectionRef})`]);
  }

  private async attachJava(
    profile: AttachProfile,
    profileName: string,
    breakpoints: Readonly<Record<string, readonly number[]>>,
    pathRules: readonly PathRule[] | undefined,
    pathMapping: CompiledPathMapping | undefined,
    signal?: AbortSignal,
  ): Promise<DebugResult<SessionSnapshot>> {
    if (isAborted(signal)) return this.cancelledResult();
    if (this.options.config.java?.jdtlsHome === undefined || this.options.config.java?.javaDebugPlugin === undefined) {
      return failed("unavailable", this.state(), "E_JDTLS", ["java.jdtlsHome and java.javaDebugPlugin must be configured"]);
    }
    const accessBeforeJdtls = this.accessBlocked();
    if (accessBeforeJdtls !== undefined) return accessBeforeJdtls;
    const jdtls = await (this.options.startJdtls ?? startJdtls)({
      root: this.options.root,
      agentDir: this.options.agentDir,
      config: this.options.config.java,
      ...(this.options.config.startupTimeoutMs === undefined ? {} : { timeoutMs: this.options.config.startupTimeoutMs }),
      ...(signal === undefined ? {} : { signal }),
    });
    if (!jdtls.ok) {
      if (jdtls.code === "E_CANCELLED") return this.cancelledResult();
      if (jdtls.code === "E_CLEANUP_FAILED") {
        return jdtls.process === undefined
          ? failed("error", "cleanup_failed", "E_CLEANUP_FAILED", [jdtls.message])
          : this.recordProcessResidue("java", jdtls.process, jdtls.message);
      }
      return failed("unavailable", this.state(), jdtls.code, [jdtls.message]);
    }
    if (isAborted(signal)) {
      const cleanupFailure = await this.disposeJdtlsSession(jdtls.session);
      if (cleanupFailure !== undefined) return cleanupFailure;
      return this.cancelledResult();
    }
    const accessAfterJdtls = this.accessBlocked();
    if (accessAfterJdtls !== undefined) {
      const cleanupFailure = await this.disposeJdtlsSession(jdtls.session);
      if (cleanupFailure !== undefined) return cleanupFailure;
      return accessAfterJdtls;
    }
    const generation = ++this.generationValue;
    const identity = { owner: this.options.owner, id: randomUUID(), generation, root: this.options.root };
    let socket;
    try {
      socket = await connectLoopback(jdtls.session.port, 5_000, "127.0.0.1", signal);
    } catch (error) {
      const cleanupFailure = await this.disposeJdtlsSession(jdtls.session);
      if (cleanupFailure !== undefined) return cleanupFailure;
      if (isAborted(signal)) return this.cancelledResult();
      return failed("unavailable", this.state(), "E_JDTLS", [error instanceof Error ? error.message : String(error)]);
    }
    const client = new DapClient(
      streamsTransport(socket, socket, () => {
        socket.end();
        socket.destroy();
      }),
    );
    const resolved: ResolvedAdapter = { id: "java", command: [], source: "config" };
    const descriptor = adapterFor("java");
    const session = this.createSession(
      identity,
      resolved,
      descriptor,
      {
        client,
        endpoint: { host: "127.0.0.1", port: jdtls.session.port },
        descriptor,
        ...(jdtls.session.process === undefined ? {} : { process: jdtls.session.process }),
      },
      true,
    );
    const attachArgs = descriptor.attachArguments?.({
      host: profile.host ?? "127.0.0.1",
      port: profile.port ?? 0,
      pathMappings: pathRules ?? [],
      cwd: this.options.root,
      ...(profile.pid === undefined ? {} : { pid: profile.pid }),
      ...(profile.sourcePaths === undefined
        ? {}
        : { sourcePaths: profile.sourcePaths.map((entry) => (entry.startsWith("/") ? entry : join(this.options.root, entry))) }),
    }) ?? {};
    const handshake = await session.startAttach(
      { cwd: this.options.root, breakpoints },
      attachArgs,
      pathMapping,
      signal,
    );
    if (handshake.status !== "ok") {
      const cleanup = await this.finishSession(session, jdtls.session.dispose);
      return cleanup === undefined ? handshake : failed(handshake.status, cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
    }
    const postHandshake = this.accessBlocked();
    if (postHandshake !== undefined || isAborted(signal)) {
      const cleanup = await this.finishSession(session, jdtls.session.dispose);
      if (cleanup !== undefined) return failed("error", cleanup.state, "E_CLEANUP_FAILED", cleanup.result.residual);
      return postHandshake ?? this.cancelledResult();
    }
    this.install(session, resolved, generation, jdtls.session.dispose);
    const snapshot = session.snapshot();
    return ok(snapshot.state, snapshot, [`attached to ${profileName} (${profile.connectionRef ?? "java"})`]);
  }

  async execute(input: DebugToolInput, signal?: AbortSignal): Promise<DebugResult<unknown>> {
    this.touch();
    const session = this.active?.session;
    if (input.acknowledge_detach !== undefined && input.action !== "terminate") {
      return failed("error", session?.state ?? this.state(), "E_INPUT", ["acknowledge_detach is only valid with terminate"]);
    }
    switch (input.action) {
      case "status":
        return this.status();
      case "terminate":
        return this.terminate(input.acknowledge_detach === true);
      case "launch":
        return this.launch(input, signal);
      case "attach":
        return this.attach(input, undefined, signal);
      default:
        break;
    }
    if (session === undefined) {
      return failed("unavailable", this.state(), "E_NO_SESSION", ["no debug session; launch or attach first"]);
    }
    const access = this.accessBlocked();
    if (access !== undefined) return access;
    if (signal?.aborted === true) return failed("cancelled", session.state, "E_CANCELLED", ["operation cancelled"]);
    const file = input.file === undefined ? undefined : await this.resolveFile(input.file);
    const requireFile = (): string | undefined => file?.path;
    switch (input.action) {
      case "set_breakpoint": {
        const path = requireFile();
        if (path === undefined || input.line === undefined) {
          return failed("error", session.state, "E_INPUT", ["file and line are required"]);
        }
        return session.setBreakpoint(path, input.line, signal);
      }
      case "remove_breakpoint": {
        const path = requireFile();
        if (path === undefined || input.line === undefined) {
          return failed("error", session.state, "E_INPUT", ["file and line are required"]);
        }
        return session.removeBreakpoint(path, input.line, signal);
      }
      case "sync_breakpoints": {
        const path = requireFile();
        if (path === undefined) return failed("error", session.state, "E_INPUT", ["file is required"]);
        return session.syncBreakpoints(path, signal);
      }
      case "continue":
      case "pause":
      case "step_in":
      case "step_over":
      case "step_out":
        return session.resume(input.action, input.thread, signal);
      case "threads":
        return session.getThreads(signal);
      case "stack_trace":
        return session.stackTrace(input.thread, input.limit ?? 10, input.cursor, signal);
      case "scopes": {
        if (input.handle === undefined) return failed("error", session.state, "E_INPUT", ["handle is required"]);
        return session.scopes(input.handle, signal);
      }
      case "variables": {
        if (input.handle === undefined) return failed("error", session.state, "E_INPUT", ["handle is required"]);
        return session.variables(input.handle, input.limit ?? 20, input.cursor, signal);
      }
      case "evaluate": {
        if (input.expression === undefined || input.expression.length === 0) {
          return failed("error", session.state, "E_INPUT", ["expression is required"]);
        }
        if (Buffer.byteLength(input.expression, "utf8") > MAX_EXPRESSION_BYTES) {
          return failed("error", session.state, "E_INPUT", [`expression exceeds ${MAX_EXPRESSION_BYTES} bytes`]);
        }
        if (!this.options.policy.canEvaluate(this.generationValue)) {
          return failed("denied", session.state, "E_AUTH_REQUIRED", ["此调试操作需要用户授权"]);
        }
        return session.evaluate(input.handle, input.expression, signal);
      }
      case "output": {
        const first = session.readOutput(input.cursor, input.limit ?? 4 * 1024);
        if (first.status === "ok" && (first.data as { text?: string } | undefined)?.text === "") {
          const arrived = await session.waitForOutput(500, signal);
          if (isAborted(signal)) return failed("cancelled", session.state, "E_CANCELLED", ["operation cancelled"]);
          if (arrived) return session.readOutput(input.cursor, input.limit ?? 4 * 1024);
        }
        return first;
      }
      default:
        return failed("error", session.state, "E_INPUT", [`unknown action: ${String(input.action)}`]);
    }
  }

  async status(): Promise<DebugResult<SessionSnapshot>> {
    const session = this.active?.session;
    if (session === undefined) {
      if (this.residueValue !== undefined) {
        return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", this.residueValue.result.residual);
      }
      return ok("terminated", undefined as never);
    }
    return ok(session.state, session.snapshot());
  }

  async terminate(acknowledgeDetach = false): Promise<DebugResult<CleanupResult>> {
    this.startController?.abort();
    await this.whenIdle();
    const existing = this.cleanupTask;
    if (existing !== undefined) return existing;
    const active = this.active;
    if (active !== undefined) return this.startActiveCleanup(active, "terminate");
    if (this.residueSession !== undefined || this.residueProcess !== undefined || this.residueValue !== undefined) {
      return this.startResidueCleanup(acknowledgeDetach);
    }
    return ok("terminated", {
      session: "released",
      adapter: "released",
      target: "detached",
      residual: [],
    });
  }

  async dispose(reason: string): Promise<void> {
    this.disposed = true;
    this.startController?.abort();
    this.stopIdleTimer();
    await this.whenIdle();
    this.stopIdleTimer();
    if (this.cleanupTask !== undefined) {
      await this.cleanupTask;
      return;
    }
    const active = this.active;
    if (active === undefined) return;
    await this.startActiveCleanup(active, reason);
  }

  private startActiveCleanup(active: ActiveSession, reason: string): Promise<DebugResult<CleanupResult>> {
    if (this.cleanupTask !== undefined) return this.cleanupTask;
    this.active = undefined;
    this.stopIdleTimer();
    const task = (async (): Promise<DebugResult<CleanupResult>> => {
      const cleanup = await this.runSessionCleanup(active.session, active.jdtlsDispose, reason, false);
      if (cleanup.adapter === "failed" || cleanup.target === "failed" || cleanup.residual.length > 0) {
        this.setSessionResidue(active.session, cleanup, active.jdtlsDispose);
        return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", cleanup.residual);
      }
      this.clearResidue();
      return ok("terminated", cleanup);
    })();
    this.cleanupTask = task;
    const clear = (): void => {
      if (this.cleanupTask === task) this.cleanupTask = undefined;
    };
    task.then(clear, clear);
    return task;
  }

  private startResidueCleanup(acknowledgeDetach: boolean): Promise<DebugResult<CleanupResult>> {
    if (this.cleanupTask !== undefined) return this.cleanupTask;
    const task = this.retryResidueCleanup(acknowledgeDetach);
    this.cleanupTask = task;
    const clear = (): void => {
      if (this.cleanupTask === task) this.cleanupTask = undefined;
    };
    task.then(clear, clear);
    return task;
  }

  private async retryResidueCleanup(acknowledgeDetach: boolean): Promise<DebugResult<CleanupResult>> {
    const retry = this.residueSession;
    if (retry !== undefined) {
      const existing = this.residueValue?.result;
      if (
        retry.externalTarget &&
        existing !== undefined &&
        existing.adapter === "released" &&
        existing.target === "unknown"
      ) {
        if (!acknowledgeDetach) {
          const residual = existing.residual.length > 0 ? existing.residual : ["external target detach is unconfirmed"];
          return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", [
            ...residual,
            "external target detach is unconfirmed; verify the target manually, then retry terminate with acknowledge_detach: true",
          ]);
        }
        return this.clearExternalDetachGate(retry, existing);
      }
      const cleanup = await this.runSessionCleanup(retry, this.residueJdtlsDispose, "terminate retry", true);
      if (cleanup.adapter === "failed" || cleanup.target === "failed" || cleanup.residual.length > 0) {
        this.setSessionResidue(retry, cleanup, this.residueJdtlsDispose);
        if (acknowledgeDetach && retry.externalTarget && cleanup.adapter === "released" && cleanup.target === "unknown") {
          return this.clearExternalDetachGate(retry, cleanup);
        }
        return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", cleanup.residual);
      }
      this.clearResidue();
      retry.dispose();
      return ok("terminated", cleanup);
    }
    if (this.residueProcess !== undefined) {
      const release = await this.releaseResidueProcess(this.residueProcess);
      if (!release.clean) {
        if (this.residueValue !== undefined) {
          this.residueValue = {
            ...this.residueValue,
            result: { ...this.residueValue.result, residual: release.residual },
          };
        }
        return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", release.residual);
      }
      this.clearResidue();
      return ok("terminated", {
        session: "released",
        adapter: "released",
        target: "unknown",
        residual: [],
      });
    }
    if (this.residueValue !== undefined) {
      return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", this.residueValue.result.residual);
    }
    return ok("terminated", {
      session: "released",
      adapter: "released",
      target: "detached",
      residual: [],
    });
  }

  private clearExternalDetachGate(
    session: DebugSession,
    cleanup: CleanupResult,
  ): DebugResult<CleanupResult> {
    this.clearResidue();
    session.dispose();
    return ok(
      "terminated",
      { ...cleanup, target: "unknown", residual: [] },
      ["external target detach was not confirmed by the adapter; cleanup gate cleared after explicit acknowledgement"],
    );
  }

  private clearResidue(): void {
    this.residueValue = undefined;
    this.residueSession = undefined;
    this.residueProcess = undefined;
    this.residueJdtlsDispose = undefined;
  }

  private setSessionResidue(
    session: DebugSession,
    cleanup: CleanupResult,
    jdtlsDispose: (() => Promise<JdtlsDisposeResult>) | undefined,
  ): void {
    this.residueValue = {
      sessionId: session.sessionId,
      adapter: session.descriptor.id,
      state: "cleanup_failed",
      result: cleanup,
    };
    this.residueSession = session;
    this.residueProcess = undefined;
    this.residueJdtlsDispose = jdtlsDispose;
  }

  private async runSessionCleanup(
    session: DebugSession,
    jdtlsDispose: (() => Promise<JdtlsDisposeResult>) | undefined,
    reason: string,
    retry: boolean,
  ): Promise<CleanupResult> {
    let base: CleanupResult;
    try {
      base = retry ? await session.retryCleanup(reason) : await session.requestCleanup(reason);
    } catch (error) {
      base = {
        session: "released",
        adapter: "failed",
        target: "unknown",
        residual: [`session cleanup failed: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
    const merged: CleanupResult = { ...base, residual: [...base.residual] };
    if (jdtlsDispose !== undefined) {
      try {
        const result = await jdtlsDispose();
        if (!result.clean) {
          merged.adapter = "failed";
          merged.residual.push(...(result.residual.length > 0 ? result.residual : ["JDT LS process group still alive"]));
        }
      } catch (error) {
        merged.adapter = "failed";
        merged.residual.push(`JDT LS cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return merged;
  }

  residueDiagnostic(): string | undefined {
    if (this.residueValue === undefined) return undefined;
    return `pi-dap cleanup_failed: ${this.residueValue.result.residual.join("; ")}`;
  }

  /** 清理过程中抛错时登记为 residue，阻止不安全的重新启动。 */
  recordCleanupFailure(message: string): void {
    const active = this.active;
    this.residueValue = {
      sessionId: active?.session.sessionId ?? "unknown",
      adapter: active?.adapter.id ?? "unknown",
      state: "cleanup_failed",
      result: { session: "released", adapter: "failed", target: "unknown", residual: [message] },
    };
    this.residueSession = active?.session;
    this.residueJdtlsDispose = undefined;
  }

  /** 等待当前 launch/attach 结束，供撤销/关闭在清理前收敛迟到 install。 */
  async whenIdle(): Promise<void> {
    const task = this.startTask;
    if (task !== undefined) await task.catch(() => undefined);
  }

  // ------------------------------------------------------------------ helpers

  private state(): State {
    return this.active?.session.state ?? (this.residueValue === undefined ? "terminated" : "cleanup_failed");
  }

  private cancelledResult<T = unknown>(): DebugResult<T> {
    return failed("cancelled", this.state(), "E_CANCELLED", ["operation cancelled"]);
  }

  private connectionFailure(
    connection: { code: string; message: string; residual?: string[]; process?: ManagedProcess },
    adapterId: string,
  ): DebugResult<SessionSnapshot> {
    if (connection.code === "E_CANCELLED") {
      return failed("cancelled", this.state(), "E_CANCELLED", [connection.message]);
    }
    const residual = connection.residual ?? [];
    if (residual.length > 0 || connection.code === "E_CLEANUP_FAILED") {
      const details = residual.length > 0 ? residual : [connection.message];
      this.residueValue = {
        sessionId: `connection-${randomUUID()}`,
        adapter: adapterId,
        state: "cleanup_failed",
        result: { session: "released", adapter: "failed", target: "unknown", residual: details },
      };
      this.residueProcess = connection.process;
      this.residueSession = undefined;
      return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", details);
    }
    return failed("unavailable", this.state(), connection.code, [connection.message]);
  }

  private recordProcessResidue(adapterId: string, processHandle: ManagedProcess, message: string): DebugResult<SessionSnapshot> {
    this.residueValue = {
      sessionId: `process-${randomUUID()}`,
      adapter: adapterId,
      state: "cleanup_failed",
      result: { session: "released", adapter: "failed", target: "unknown", residual: [message] },
    };
    this.residueProcess = processHandle;
    this.residueSession = undefined;
    return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", [message]);
  }

  private async releaseResidueProcess(processHandle: ManagedProcess): Promise<{ clean: boolean; residual: string[] }> {
    const result = await terminateProcessGroup(processHandle, { termTimeoutMs: 2_000, killTimeoutMs: 2_000 });
    let clean = result.clean;
    if (!clean) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      clean = !processHandle.isGroupAlive();
    }
    if (clean) return { clean: true, residual: [] };
    return { clean: false, residual: [`adapter process group ${processHandle.pid} is still alive`] };
  }

  private startBlocked(): DebugResult<SessionSnapshot> | undefined {
    if (this.starting) {
      return failed("error", this.state(), "E_BUSY", ["another debug session is starting"]);
    }
    if (this.cleanupTask !== undefined) {
      return failed("error", this.state(), "E_BUSY", ["previous debug session is still cleaning up"]);
    }
    if (this.residueValue !== undefined) {
      return failed("error", "cleanup_failed", "E_CLEANUP_FAILED", [
        "previous debug session cleanup failed; run terminate to retry",
      ]);
    }
    if (this.active !== undefined) {
      return failed(
        "error",
        this.active.session.state,
        "E_BUSY",
        [`a debug session is already active (${this.active.session.sessionId}); terminate it first`],
      );
    }
    return this.accessBlocked();
  }

  private accessBlocked(): DebugResult<SessionSnapshot> | undefined {
    if (this.disposed) {
      return failed("error", this.state(), "E_DISPOSED", ["debug service has been disposed"]);
    }
    if (!this.options.trusted) {
      return failed("denied", this.state(), "E_UNTRUSTED", ["debugging requires a trusted project"]);
    }
    if (this.options.checkPermission !== undefined) {
      const scopeId = this.options.policy.currentScope;
      if (scopeId === undefined || !this.options.checkPermission(scopeId)) {
        return failed("denied", this.state(), "E_AUTH_REQUIRED", ["此调试操作需要用户授权"]);
      }
    }
    return undefined;
  }

  private selectAdapter(explicit: string | undefined, profile: AdapterId | undefined, program: string | undefined): AdapterId | undefined {
    if (explicit !== undefined) return normalizeAdapterId(explicit);
    if (profile !== undefined) return profile;
    if (program !== undefined) return detectAdapter(program);
    return undefined;
  }

  private async resolveCwd(raw: string | undefined): Promise<{ ok: true; cwd: string } | { ok: false; code: string; message: string }> {
    if (raw !== undefined && Buffer.byteLength(raw, "utf8") > MAX_CWD_BYTES) {
      return { ok: false, code: "E_INPUT", message: "cwd is too long" };
    }
    const candidate = raw === undefined ? this.options.root : isAbsolute(raw) ? raw : join(this.options.root, raw);
    const canonical = await canonicalize(candidate);
    if (canonical === undefined) return { ok: false, code: "E_CWD", message: "cwd does not exist" };
    if (!isInside(canonical, this.options.root)) {
      return { ok: false, code: "E_CWD", message: "cwd must be inside the workspace" };
    }
    return { ok: true, cwd: canonical };
  }

  private async resolveProgram(raw: string, cwd: string, allowDirectory = false): Promise<string | undefined> {
    const candidate = isAbsolute(raw) ? raw : join(cwd, raw);
    const canonical = await canonicalize(candidate);
    if (canonical === undefined || !isInside(canonical, this.options.root)) return undefined;
    try {
      const info = await stat(canonical);
      return info.isFile() || (allowDirectory && info.isDirectory()) ? canonical : undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveFile(raw: string): Promise<{ path: string; display: string } | undefined> {
    const candidate = isAbsolute(raw) ? raw : join(this.options.root, raw);
    const canonical = await canonicalize(candidate);
    if (canonical === undefined || !isInside(canonical, this.options.root)) return undefined;
    return { path: canonical, display: displayPath(this.options.root, canonical) };
  }

  private async resolveBreakpoints(
    raw: readonly { file: string; line: number }[] | undefined,
  ): Promise<{ ok: true; map: Record<string, number[]> } | { ok: false; status: "error" | "denied"; code: string; message: string }> {
    const map: Record<string, number[]> = {};
    for (const entry of raw ?? []) {
      if (!Number.isInteger(entry.line) || entry.line < 1) {
        return { ok: false, status: "error", code: "E_INPUT", message: `invalid breakpoint line: ${entry.line}` };
      }
      const file = await this.resolveFile(entry.file);
      if (file === undefined) {
        return { ok: false, status: "denied", code: "E_FILE", message: `breakpoint file escapes the workspace: ${entry.file}` };
      }
      const lines = map[file.path] ?? [];
      if (lines.length >= 20) return { ok: false, status: "error", code: "E_LIMIT", message: "at most 20 breakpoints per file" };
      lines.push(entry.line);
      map[file.path] = lines;
    }
    return { ok: true, map };
  }

  private async prepareMapping(
    profile: Profile | undefined,
  ): Promise<{ ok: true; mapping?: CompiledPathMapping; rules?: PathRule[] } | { ok: false; code: string; message: string }> {
    const raw = profile?.pathMappings;
    if (raw === undefined) return { ok: true };
    const compiled = await compilePathMappings(this.options.root, raw);
    if (!compiled.ok) return { ok: false, code: compiled.code, message: compiled.message };
    return {
      ok: true,
      mapping: compiled.mapping,
      rules: raw.map((entry) => ({
        debugPrefix: entry.debugPrefix,
        localRoot: entry.localRoot,
      })),
    };
  }

  private async authorizeAttach(
    profileName: string,
    profile: AttachProfile,
    approval: { mode: "interactive" } | { mode: "preauthorized" } | undefined,
  ): Promise<{ ok: true } | { ok: false; code: "E_AUTH_REQUIRED" | "E_AUTH_REVOKED"; message: string }> {
    const gen = this.generationValue + 1;
    const targetKey = `${identityKey(profile.targetIdentity)}:${profile.adapter}`;
    if (approval?.mode === "interactive") {
      const consumed = this.options.policy.consumeAttach({
        owner: this.options.owner,
        scopeId: this.options.policy.currentScope ?? "",
        profile: profileName,
        generation: gen,
        targetKey,
      });
      if (!consumed) {
        return { ok: false, code: "E_AUTH_REQUIRED", message: "此调试操作需要用户授权" };
      }
      return { ok: true };
    }
    const entries = this.options.config.preauthorizations ?? [];
    for (const entry of entries) {
      if (entry.action !== "attach") continue;
      if (
        matchesPreauthorization(entry, {
          workspaceRoot: this.options.root,
          profile: profileName,
          target: profile.targetIdentity!,
          ...(profile.listenerIdentity === undefined ? {} : { listener: profile.listenerIdentity }),
          ...(profile.connectionRef === undefined ? {} : { connectionRef: profile.connectionRef }),
          now: Date.now(),
        })
      ) {
        return { ok: true };
      }
    }
    return { ok: false, code: "E_AUTH_REQUIRED", message: "此调试操作需要用户授权" };
  }

  private async verifyAttachIdentity(
    profile: AttachProfile,
  ): Promise<{ ok: true } | { ok: false; code: "E_AUTH_REVOKED" | "E_IDENTITY"; message: string }> {
    const target = profile.targetIdentity!;
    const liveTarget = await readProcessIdentity(target.pid);
    if (liveTarget === undefined || liveTarget.uid !== target.uid || liveTarget.startIdentity !== target.startIdentity) {
      return { ok: false, code: "E_IDENTITY", message: "target process identity changed or exited" };
    }
    const listener = profile.listenerIdentity;
    if (listener === undefined || profile.port === undefined) return { ok: true };
    const liveListener = await readProcessIdentity(listener.pid);
    if (liveListener === undefined || liveListener.uid !== listener.uid || liveListener.startIdentity !== listener.startIdentity) {
      return { ok: false, code: "E_IDENTITY", message: "listener process identity changed or exited" };
    }
    const deadline = Date.now() + 2_000;
    let matching = false;
    while (!matching && Date.now() < deadline) {
      const sockets = await readLoopbackListeners(profile.port);
      matching = sockets.some((entry) => entry.pid === listener.pid && entry.uid === listener.uid);
      if (!matching) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!matching) {
      return { ok: false, code: "E_IDENTITY", message: "loopback endpoint is not owned by the approved listener" };
    }
    return { ok: true };
  }

  private createSession(
    identity: { owner: string; id: string; generation: number; root: string },
    resolved: ResolvedAdapter,
    descriptor: AdapterDescriptor,
    connection: EstablishedConnection,
    externalTarget = false,
  ): DebugSession {
    const sessionOptions: ConstructorParameters<typeof DebugSession>[0] = {
      identity,
      adapter: resolved,
      descriptor,
      client: connection.client,
      ...(connection.process === undefined ? {} : { process: connection.process }),
      ...(connection.endpoint === undefined ? {} : { endpoint: connection.endpoint }),
      startupTimeoutMs: Math.min(this.options.config.startupTimeoutMs ?? 45_000, MAX_STARTUP_TIMEOUT_MS),
      externalTarget,
    };
    return this.options.createSession?.(sessionOptions) ?? new DebugSession(sessionOptions);
  }

  private async finishSession(
    session: DebugSession,
    jdtlsDispose?: () => Promise<JdtlsDisposeResult>,
  ): Promise<{ state: State; result: CleanupResult } | undefined> {
    const cleanup = await this.runSessionCleanup(session, jdtlsDispose, "startup failure", false);
    session.dispose();
    if (cleanup.adapter === "failed" || cleanup.target === "failed" || cleanup.residual.length > 0) {
      this.setSessionResidue(session, cleanup, jdtlsDispose);
      return { state: "cleanup_failed", result: cleanup };
    }
    return undefined;
  }

  private async disposeJdtlsSession(session: JdtlsSession): Promise<DebugResult<SessionSnapshot> | undefined> {
    let result: JdtlsDisposeResult;
    try {
      result = await session.dispose();
    } catch (error) {
      result = {
        clean: false,
        residual: [`JDT LS cleanup failed: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
    if (result.clean) return undefined;
    const residual = result.residual.length > 0 ? result.residual : ["JDT LS process group still alive"];
    return this.recordProcessResidue("java", session.process, residual.join("; "));
  }

  private install(
    session: DebugSession,
    resolved: ResolvedAdapter,
    generation: number,
    jdtlsDispose?: () => Promise<JdtlsDisposeResult>,
  ): void {
    const active: ActiveSession = {
      session,
      adapter: resolved,
      generation,
      lastActivity: Date.now(),
      ...(jdtlsDispose === undefined ? {} : { jdtlsDispose }),
    };
    this.active = active;
    session.onCleanup(() => {
      if (this.active?.session !== session) return;
      void this.startActiveCleanup(active, "session cleanup");
    });
    this.startIdleTimer();
  }

  private touch(): void {
    if (this.active !== undefined) this.active.lastActivity = Date.now();
  }

  private startIdleTimer(): void {
    this.stopIdleTimer();
    const idleTimeoutMs = this.options.config.idleTimeoutMs ?? 10 * 60_000;
    if (idleTimeoutMs <= 0) return;
    this.idleTimer = setInterval(() => {
      void this.checkIdle(idleTimeoutMs);
    }, IDLE_CHECK_MS);
    this.idleTimer.unref?.();
  }

  private async checkIdle(idleTimeoutMs: number): Promise<void> {
    const active = this.active;
    if (active === undefined) return;
    if (Date.now() - active.lastActivity < idleTimeoutMs) return;
    await this.terminate();
  }

  private stopIdleTimer(): void {
    if (this.idleTimer !== undefined) clearInterval(this.idleTimer);
    this.idleTimer = undefined;
  }

}

export function createService(options: ServiceOptions): DebugService {
  return new DebugService(options);
}
