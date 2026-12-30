import { randomUUID } from "node:crypto";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { AdapterResolver } from "../adapters/resolve.js";
import { loadUserConfig, type DapConfig, type Profile } from "../config.js";
import type { DebugToolInput } from "../core/actions.js";
import { formatResult } from "../core/format.js";
import { canonicalize } from "../core/paths.js";
import { DebugPolicy, identityKey } from "../core/policy.js";
import { buildDetails, buildPendingDetails } from "../core/result-details.js";
import { isAborted } from "../platform/abort.js";
import { HARD_OUTPUT_BYTES, boundText } from "../core/result.js";
import { DebugService } from "../core/service.js";
import { failed, type DebugResult } from "../core/types.js";
import { renderDebugCall, renderDebugResult } from "./renderer.js";

const DEBUG_TOOL = "debug";
const CHANNEL_RECONCILE = "pi-dap:policy:v1:reconcile";
const CHANNEL_CHANGED = "pi-dap:policy:v1:changed";
const CHANNEL_CHECK = "pi-dap:policy:v1:check";

export const DEBUG_PARAMETERS = Type.Object({
  action: Type.String({
    enum: [
      "launch",
      "attach",
      "set_breakpoint",
      "remove_breakpoint",
      "sync_breakpoints",
      "continue",
      "pause",
      "step_in",
      "step_over",
      "step_out",
      "threads",
      "stack_trace",
      "scopes",
      "variables",
      "evaluate",
      "output",
      "status",
      "terminate",
    ],
    description: "Debug action to perform.",
  }),
  adapter: Type.Optional(Type.String({ description: "Adapter id: python, go, rust, node." })),
  program: Type.Optional(Type.String({ description: "Launch target inside the workspace." })),
  profile: Type.Optional(Type.String({ description: "Launch or attach profile from dap.json." })),
  args: Type.Optional(Type.Array(Type.String(), { maxItems: 64, description: "Launch argv, never shell-interpreted." })),
  cwd: Type.Optional(Type.String({ description: "Working directory inside the workspace." })),
  breakpoints: Type.Optional(
    Type.Array(
      Type.Object({ file: Type.String(), line: Type.Integer({ minimum: 1 }) }),
      { maxItems: 100, description: "Initial breakpoints for launch/attach." },
    ),
  ),
  file: Type.Optional(Type.String({ description: "Source file path." })),
  line: Type.Optional(Type.Integer({ minimum: 1, description: "1-based source line." })),
  thread: Type.Optional(Type.Integer({ minimum: 1, description: "Thread id when more than one is known." })),
  handle: Type.Optional(Type.String({ description: "Opaque frame, scope, variable or evaluate handle." })),
  expression: Type.Optional(Type.String({ maxLength: 1024, description: "Expression for evaluate." })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Maximum returned records." })),
  cursor: Type.Optional(Type.String({ description: "Cursor from a previous truncated result." })),
  acknowledge_detach: Type.Optional(
    Type.Boolean({
      description:
        "After manually verifying an external target, use with terminate to clear an unconfirmed detach cleanup gate.",
    }),
  ),
});

export type DebugToolParams = Static<typeof DEBUG_PARAMETERS>;

export interface DapExtensionOptions {
  enabled?: boolean;
  agentDir?: string;
  createService?: (options: ConstructorParameters<typeof DebugService>[0]) => DebugService;
}

interface ReconcilePayload {
  scopeId: string;
  eligible: boolean;
  sessionSerial?: number;
  reply: (value: { scopeId: string; enabled: boolean; sessionSerial?: number }) => void;
}

export function createDapExtension(options: DapExtensionOptions = {}): (pi: ExtensionAPI) => void {
  return (pi) => {
    const bridge = new Bridge(pi, options);
    bridge.register();
  };
}

class Bridge {
  private readonly pi: ExtensionAPI;
  private readonly options: DapExtensionOptions;
  private readonly policy = new DebugPolicy();
  private readonly owner = randomUUID();
  private service: DebugService | undefined;
  private config: DapConfig = {};
  private root: string | undefined;
  private pendingIntent = false;
  private pendingIntentExplicit = false;
  private configDiagnostics = 0;
  private unsubscribers: Array<() => void> = [];
  private sessionSerial = 0;
  private serialStrict = false;
  private candidate: { serial: number; scopeId: string; eligible: boolean } | undefined;
  private readonly suppressedSerials = new Set<number>();
  private ensureTask: Promise<void> | undefined;
  private cleanupTask: Promise<void> | undefined;
  private cleanupService: DebugService | undefined;

  constructor(pi: ExtensionAPI, options: DapExtensionOptions) {
    this.pi = pi;
    this.options = options;
  }

  register(): void {
    this.pi.registerTool({
      name: DEBUG_TOOL,
      label: "Debug",
      description:
        "Runtime debugging via DAP: launch/attach, breakpoints, stepping, threads, stack, scopes, variables, bounded evaluate, output, status, terminate. Requires an enabled host policy bridge.",
      parameters: DEBUG_PARAMETERS,
      exposure: "direct",
      defaultActive: false,
      annotations: { readOnlyHint: false, openWorldHint: false },
      promptGuidelines: [
        "Prefer reproducing with a test first; use debug only when runtime evidence is needed.",
        "Prefer breakpoints over blind stepping, inspect only the relevant variables, and terminate the session when done.",
      ],
      prepareLoadout: () => {
        if (this.policy.canDeclare()) return undefined;
        return { hiddenDeclarations: [DEBUG_TOOL] };
      },
      renderCall: renderDebugCall,
      renderResult: renderDebugResult,
      execute: async (toolCallId, params, signal, onUpdate, ctx) =>
        this.execute(toolCallId, params as DebugToolInput, signal, onUpdate, ctx),
    });
    this.pi.registerCommand("dap", {
      description: "Enable, disable, or inspect runtime debugging (/dap on|off|status)",
      handler: async (args, ctx) => this.command(args, ctx),
    });
    this.pi.registerFlag("dap", { description: "Request the debug tool for this run", type: "boolean", default: false });
    this.pi.on("session_start", async (event) => {
      const serial = (this.sessionSerial += 1);
      this.policy.setIntent(false);
      await this.teardown("session_start");
      const loaded = await loadUserConfig(this.options.agentDir ?? getAgentDir());
      if (serial !== this.sessionSerial) return;
      this.config = loaded.config;
      this.configDiagnostics = loaded.diagnostics.length;
      const explicit =
        this.options.enabled === true ||
        (event.reason === "startup" && (this.pi.getFlag("dap") === true || process.argv.includes("--dap")));
      this.pendingIntent = explicit || loaded.config.enabled === true;
      this.pendingIntentExplicit = explicit;
      if (this.suppressedSerials.has(serial)) this.pendingIntent = false;
      const candidate = this.candidate;
      if (candidate !== undefined && candidate.serial === serial) this.bindCandidate(candidate);
    });
    this.pi.on("session_shutdown", async () => {
      this.pendingIntent = false;
      this.pendingIntentExplicit = false;
      await this.teardown("session_shutdown");
    });
    this.pi.on("session_tree", async () => {
      await this.revokeAndCleanup("session_tree");
    });
    this.pi.on("session_before_compact", async () => {
      await this.revokeAndCleanup("compaction");
    });
    this.pi.on("before_agent_start", async () => {
      // 宿主在该 hook 会重算；这里只确保撤销后不保留授权。
      if (!this.policy.canDeclare()) await this.cleanupIfActive();
    });
    this.subscribe();
  }

  private subscribe(): void {
    if (this.unsubscribers.length > 0) return;
    const offReconcile = this.pi.events.on(CHANNEL_RECONCILE, (data) => this.onReconcile(data));
    this.unsubscribers.push(offReconcile);
  }

  private onReconcile(data: unknown): void {
    if (!isRecord(data) || typeof data.scopeId !== "string" || typeof data.eligible !== "boolean") return;
    if (typeof data.reply !== "function") return;
    const scopeId = data.scopeId;
    const eligible = data.eligible;
    const reply = data.reply as ReconcilePayload["reply"];
    const rawSerial = data.sessionSerial;
    if (rawSerial === undefined) {
      if (this.serialStrict) {
        reply({ scopeId, enabled: false });
        return;
      }
      this.legacyReconcile(scopeId, eligible, reply);
      return;
    }
    if (typeof rawSerial !== "number" || !Number.isSafeInteger(rawSerial) || rawSerial <= 0) {
      reply({ scopeId, enabled: false });
      return;
    }
    const serial = rawSerial;
    this.serialStrict = true;
    if (serial !== this.sessionSerial) {
      if (serial === this.sessionSerial + 1) this.candidate = { serial, scopeId, eligible };
      reply({ scopeId, enabled: false, sessionSerial: serial });
      return;
    }
    this.candidate = undefined;
    if (this.suppressedSerials.has(serial)) {
      const previousScope = this.policy.currentScope;
      const verified = eligible && this.checkWithHost(scopeId);
      this.policy.reconcile(scopeId, verified);
      if (previousScope !== undefined && previousScope !== scopeId) void this.teardown("scope changed");
      if (!verified) void this.cleanupIfActive();
      reply({ scopeId, enabled: false, sessionSerial: serial });
      return;
    }
    if (!eligible || !this.checkWithHost(scopeId)) {
      const previousScope = this.policy.currentScope;
      this.policy.reconcile(scopeId, false);
      if (previousScope !== undefined && previousScope !== scopeId) void this.teardown("scope changed");
      this.pendingIntent = false;
      this.suppressedSerials.add(serial);
      void this.cleanupIfActive();
      reply({ scopeId, enabled: false, sessionSerial: serial });
      return;
    }
    const previousScope = this.policy.currentScope;
    this.policy.reconcile(scopeId, true);
    if (previousScope !== undefined && previousScope !== scopeId) void this.teardown("scope changed");
    this.consumePendingIntent(true);
    reply({ scopeId, enabled: this.policy.canDeclare(), sessionSerial: serial });
  }

  private legacyReconcile(scopeId: string, eligible: boolean, reply: ReconcilePayload["reply"]): void {
    const previousScope = this.policy.currentScope;
    const outcome = this.policy.reconcile(scopeId, eligible);
    if (previousScope !== undefined && previousScope !== scopeId) void this.teardown("scope changed");
    if (outcome.revoked) void this.cleanupIfActive();
    if (this.pendingIntent && eligible) this.consumePendingIntent(false);
    reply({ scopeId, enabled: this.policy.canDeclare() });
  }

  private bindCandidate(candidate: { serial: number; scopeId: string; eligible: boolean }): void {
    if (candidate.serial !== this.sessionSerial) return;
    const serial = candidate.serial;
    const eligible = candidate.eligible && this.checkWithHost(candidate.scopeId);
    const previousScope = this.policy.currentScope;
    this.policy.reconcile(candidate.scopeId, eligible);
    if (previousScope !== undefined && previousScope !== candidate.scopeId) void this.teardown("scope changed");
    if (!eligible) {
      this.pendingIntent = false;
      this.suppressedSerials.add(serial);
      return;
    }
    this.consumePendingIntent(true);
    if (this.policy.canDeclare()) {
      this.pi.events.emit(CHANNEL_CHANGED, { scopeId: candidate.scopeId, sessionSerial: serial });
    }
  }

  private consumePendingIntent(allowConfig: boolean): void {
    if (!this.pendingIntent) return;
    if (!allowConfig && !this.pendingIntentExplicit) {
      this.pendingIntent = false;
      return;
    }
    this.pendingIntent = false;
    this.pendingIntentExplicit = false;
    if (!this.policy.enabledIntent) this.policy.setIntent(true);
  }

  private checkWithHost(scopeId: string | undefined = this.policy.currentScope): boolean {
    if (scopeId === undefined) return false;
    let answer: { scopeId: string; eligible: boolean } | undefined;
    this.pi.events.emit(CHANNEL_CHECK, {
      scopeId,
      reply: (value: unknown) => {
        if (isRecord(value) && typeof value.scopeId === "string" && typeof value.eligible === "boolean") {
          answer = { scopeId: value.scopeId, eligible: value.eligible };
        }
      },
    });
    if (answer === undefined || answer.scopeId !== scopeId) return false;
    return answer.eligible;
  }

  private async command(args: string, ctx: ExtensionContext): Promise<void> {
    const command = args.trim().split(/\s+/)[0] ?? "status";
    if (command === "on") {
      if (this.policy.currentScope === undefined) {
        ctx.ui.notify("dap unavailable: host policy bridge is not connected", "warning");
        return;
      }
      if (!this.policy.check(this.policy.currentScope)) {
        const eligible = this.checkWithHost();
        if (!eligible) {
          ctx.ui.notify("dap unavailable: host policy bridge rejected debugging for this session", "warning");
          return;
        }
      }
      this.policy.setIntent(true);
      this.suppressedSerials.delete(this.sessionSerial);
      this.pi.events.emit(CHANNEL_CHANGED, {
        scopeId: this.policy.currentScope,
        sessionSerial: this.sessionSerial,
      });
      const warnings = this.configWarnings();
      ctx.ui.notify(`dap enabled${warnings === 0 ? "" : ` (${warnings} config warning(s))`}`, "info");
      return;
    }
    if (command === "off") {
      this.policy.setIntent(false);
      this.pendingIntent = false;
      this.pendingIntentExplicit = false;
      this.suppressedSerials.add(this.sessionSerial);
      await this.cleanupIfActive();
      this.pi.events.emit(CHANNEL_CHANGED, {
        scopeId: this.policy.currentScope,
        sessionSerial: this.sessionSerial,
      });
      ctx.ui.notify("dap disabled", "info");
      return;
    }
    if (command === "status") {
      const residue = this.service?.residueDiagnostic();
      const state = this.service?.session?.state ?? (residue === undefined ? "terminated" : "cleanup_failed");
      ctx.ui.notify(
        `dap ${this.policy.canDeclare() ? "enabled" : "disabled"}; session: ${state}${residue === undefined ? "" : `; ${residue}`}`,
        residue === undefined ? "info" : "warning",
      );
      return;
    }
    ctx.ui.notify("usage: /dap on|off|status", "warning");
  }

  private async ensureService(ctx: ExtensionContext): Promise<void> {
    if (this.ensureTask !== undefined) return this.ensureTask;
    const task = this.createServiceFor(ctx);
    this.ensureTask = task;
    try {
      await task;
    } finally {
      if (this.ensureTask === task) this.ensureTask = undefined;
    }
  }

  private async createServiceFor(ctx: ExtensionContext): Promise<void> {
    if (this.cleanupTask !== undefined) await this.cleanupTask;
    if (!this.policy.canDeclare()) return;
    const scopeId = this.policy.currentScope;
    const root = await canonicalize(ctx.cwd);
    if (root === undefined) return;
    if (!this.policy.canDeclare() || this.policy.currentScope !== scopeId) return;
    if (this.service !== undefined) {
      if (this.service.residueDiagnostic() !== undefined) return;
      if (this.service.isDisposed) {
        this.service = undefined;
        this.root = undefined;
      } else if (this.root === root) {
        return;
      } else {
        await this.teardown("workspace changed");
        if (this.service !== undefined) return;
      }
    }
    const loaded = await loadUserConfig(this.options.agentDir ?? getAgentDir());
    if (!this.policy.canDeclare() || this.policy.currentScope !== scopeId) return;
    this.config = loaded.config;
    this.configDiagnostics = loaded.diagnostics.length;
    this.root = root;
    const serviceOptions: ConstructorParameters<typeof DebugService>[0] = {
      owner: this.owner,
      root,
      agentDir: this.options.agentDir ?? getAgentDir(),
      trusted: ctx.isProjectTrusted(),
      config: loaded.config,
      resolver: new AdapterResolver({
        env: process.env,
        ...(loaded.config.adapters === undefined ? {} : { overrides: loaded.config.adapters }),
        ...(loaded.config.masonBin === undefined ? {} : { masonBin: loaded.config.masonBin }),
      }),
      policy: this.policy,
      checkPermission: (scopeId) => this.policy.check(scopeId),
    };
    this.service = this.options.createService?.(serviceOptions) ?? new DebugService(serviceOptions);
  }

  private async execute(
    _toolCallId: string,
    input: DebugToolInput,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: { content: Array<{ type: "text"; text: string }>; details: unknown }) => void) | undefined,
    ctx: ExtensionToolContext,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown; isError?: boolean }> {
    if (!this.policy.canDeclare()) {
      return denied("debug is disabled; the host policy bridge has not enabled it for this session");
    }
    const scopeId = this.policy.currentScope;
    if (scopeId === undefined || !this.checkWithHost()) {
      return denied("此调试操作需要用户授权");
    }
    if (!ctx.isProjectTrusted()) return denied("debugging requires a trusted project");
    const root = await canonicalize(ctx.cwd);
    if (root === undefined) return denied("cannot resolve the workspace");
    await this.ensureService(ctx);
    const service = this.service;
    if (service === undefined || this.root !== root) return denied("debug session is bound to a different workspace");

    if (input.action === "terminate" && input.acknowledge_detach === true) {
      const pendingDetach = service.pendingExternalDetach;
      if (pendingDetach === undefined) {
        return denied("no unconfirmed external detach cleanup gate to acknowledge");
      }
      if (!ctx.hasUI) {
        return denied("external detach acknowledgement requires user confirmation in a UI session");
      }
      const approved = await ctx.ui.confirm(
        "Confirm external detach",
        "Only acknowledge if you have manually verified the external debug target. pi-dap will not terminate the external target.",
      );
      if (!approved) return denied("external detach acknowledgement was not confirmed by the user");
      if (isAborted(signal)) return denied("operation cancelled");
      if (!this.confirmationStillValid(service, ctx, scopeId, root)) return denied("此调试操作需要用户授权");
      const currentDetach = service.pendingExternalDetach;
      if (
        currentDetach === undefined ||
        currentDetach.sessionId !== pendingDetach.sessionId ||
        currentDetach.adapter !== pendingDetach.adapter
      ) {
        return denied("external detach cleanup state changed during confirmation");
      }
    }

    try {
      onUpdate?.({
        content: [{ type: "text", text: `debug ${input.action} in progress` }],
        details: buildPendingDetails(input.action),
      });
    } catch {
      // 部分结果回调失败不影响最终结果。
    }

    const startedAt = performance.now();
    let result = await this.dispatch(service, input, signal);
    if (result.status === "denied" && result.code === "E_AUTH_REQUIRED") {
      result = await this.approveAndRetry(service, input, ctx, result, signal, scopeId, root);
    }
    const elapsed = Math.round(performance.now() - startedAt);
    const text = boundText(formatResult(input.action, result, root), HARD_OUTPUT_BYTES).text;
    const details = buildDetails(input.action, result, elapsed, this.config.ui);
    const isError =
      result.status === "error" ||
      result.status === "denied" ||
      result.status === "unsupported" ||
      result.status === "unavailable" ||
      result.status === "cancelled";
    return { content: [{ type: "text", text }], details: details ?? undefined, ...(isError ? { isError: true } : {}) };
  }

  private async dispatch(service: DebugService, input: DebugToolInput, signal?: AbortSignal): Promise<DebugResult<unknown>> {
    if (input.action === "launch") return service.launch(input, signal);
    if (input.action === "attach") return service.attach(input, { mode: "preauthorized" }, signal);
    return service.execute(input, signal);
  }

  private async approveAndRetry(
    service: DebugService,
    input: DebugToolInput,
    ctx: ExtensionToolContext,
    first: DebugResult<unknown>,
    signal: AbortSignal | undefined,
    scopeId: string,
    root: string,
  ): Promise<DebugResult<unknown>> {
    if (isAborted(signal)) return this.cancelledResult(service);
    if (!this.confirmationStillValid(service, ctx, scopeId, root)) return this.authorizationDenied(service);
    const generationAtRequest = service.generation;
    const sessionIdAtRequest = service.session?.sessionId;
    if (input.action === "evaluate") {
      if (!ctx.hasUI) return first;
      const approved = await ctx.ui.confirm(
        "Debug evaluate",
        "Evaluate an expression in the paused target? Expressions may have side effects.",
      );
      if (!approved) return first;
      if (isAborted(signal)) return this.cancelledResult(service);
      if (
        !this.confirmationStillValid(service, ctx, scopeId, root) ||
        service.generation !== generationAtRequest ||
        service.session?.sessionId !== sessionIdAtRequest
      ) {
        return this.authorizationDenied(service);
      }
      this.policy.authorizeEvaluate(generationAtRequest);
      return service.execute(input, signal);
    }
    if (input.action === "attach") {
      if (!ctx.hasUI) return first;
      const profileName = input.profile;
      if (profileName === undefined) return first;
      const profile = this.config.profiles?.[profileName];
      if (profile === undefined || profile.request !== "attach") return first;
      const attachGeneration = generationAtRequest + 1;
      const approved = await ctx.ui.confirm(
        "Attach debugger",
        `Attach to profile ${profileName} (${profile.host}:${profile.port})? External targets are never signalled.`,
      );
      if (!approved) return first;
      if (isAborted(signal)) return this.cancelledResult(service);
      if (
        !this.confirmationStillValid(service, ctx, scopeId, root) ||
        service.generation + 1 !== attachGeneration ||
        service.session !== undefined
      ) {
        return this.authorizationDenied(service);
      }
      this.policy.authorizeAttach({
        owner: this.owner,
        scopeId,
        profile: profileName,
        workspaceRoot: root,
        generation: attachGeneration,
        targetKey: targetKeyFor(profile),
        ...(profile.connectionRef === undefined ? {} : { connectionRef: profile.connectionRef }),
      });
      return service.attach(input, { mode: "interactive" }, signal);
    }
    return first;
  }

  private confirmationStillValid(service: DebugService, ctx: ExtensionToolContext, scopeId: string, root: string): boolean {
    return (
      this.service === service &&
      this.root === root &&
      !service.isDisposed &&
      this.policy.currentScope === scopeId &&
      this.policy.check(scopeId) &&
      this.checkWithHost(scopeId) &&
      ctx.isProjectTrusted()
    );
  }

  private authorizationDenied(service: DebugService): DebugResult<unknown> {
    const state = service.session?.state ?? (service.residueDiagnostic() === undefined ? "terminated" : "cleanup_failed");
    return failed("denied", state, "E_AUTH_REQUIRED", ["此调试操作需要用户授权"]);
  }

  private cancelledResult(service: DebugService): DebugResult<unknown> {
    const state = service.session?.state ?? (service.residueDiagnostic() === undefined ? "terminated" : "cleanup_failed");
    return failed("cancelled", state, "E_CANCELLED", ["operation cancelled"]);
  }

  private async revokeAndCleanup(reason: string): Promise<void> {
    this.policy.setIntent(false);
    this.pendingIntent = false;
    this.pendingIntentExplicit = false;
    this.suppressedSerials.add(this.sessionSerial);
    await this.cleanupIfActive();
    await this.teardown(reason);
    this.pi.events.emit(CHANNEL_CHANGED, {
      scopeId: this.policy.currentScope,
      sessionSerial: this.sessionSerial,
    });
  }

  private async cleanupIfActive(): Promise<void> {
    const service = this.service;
    if (service === undefined) return;
    if (service.session === undefined && service.residueDiagnostic() !== undefined) {
      await service.terminate();
      if (this.service === service && service.residueDiagnostic() === undefined) {
        this.service = undefined;
        this.root = undefined;
      }
      return;
    }
    await this.disposeService(service, "authorization revoked");
  }

  private async teardown(reason: string): Promise<void> {
    const service = this.service;
    if (service === undefined) {
      this.root = undefined;
      return;
    }
    await this.disposeService(service, reason);
  }

  private async disposeService(service: DebugService, reason: string): Promise<void> {
    if (this.cleanupService === service && this.cleanupTask !== undefined) return this.cleanupTask;
    const task = (async () => {
      try {
        await service.dispose(reason);
      } catch (error) {
        service.recordCleanupFailure(error instanceof Error ? error.message : String(error));
        return;
      }
      if (this.service === service && service.residueDiagnostic() === undefined) {
        this.service = undefined;
        this.root = undefined;
      }
    })();
    this.cleanupService = service;
    this.cleanupTask = task;
    try {
      await task;
    } finally {
      if (this.cleanupTask === task) {
        this.cleanupTask = undefined;
        this.cleanupService = undefined;
      }
    }
  }

  private configWarnings(): number {
    return this.configDiagnostics;
  }
}

function targetKeyFor(profile: Profile): string {
  if (profile.request !== "attach") return profile.adapter;
  return `${identityKey(profile.targetIdentity)}:${profile.adapter}`;
}

function denied(message: string): { content: Array<{ type: "text"; text: string }>; details: unknown; isError: true } {
  return { content: [{ type: "text", text: `denied (E_AUTH_REQUIRED): ${message}` }], details: undefined, isError: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
