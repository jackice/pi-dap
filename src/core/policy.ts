import type { ProcessIdentityConfig } from "../config.js";

export interface AttachAuthorization {
  owner: string;
  scopeId: string;
  profile: string;
  workspaceRoot: string;
  generation: number;
  targetKey: string;
  listenerKey?: string;
  connectionRef?: string;
}

export interface PreauthorizationContext {
  workspaceRoot: string;
  profile: string;
  target: ProcessIdentityConfig;
  listener?: ProcessIdentityConfig;
  connectionRef?: string;
  now: number;
}

export type PolicyDenial = { ok: false; code: "E_AUTH_REQUIRED" | "E_AUTH_REVOKED"; message: string };

export const AUTHORIZATION_DENIED_MESSAGE = "此调试操作需要用户授权";

/** DAP 授权状态：宿主桥接许可、本扩展启用意图、attach/evaluate 交互授权。 */
export class DebugPolicy {
  private scopeId: string | undefined;
  private bridgeConfirmed = false;
  private eligible = false;
  private intent = false;
  private generation = 0;
  private attachGrant: AttachAuthorization | undefined;
  private evaluateGeneration: number | undefined;

  get currentScope(): string | undefined {
    return this.scopeId;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get enabledIntent(): boolean {
    return this.intent;
  }

  /** 宿主 reconcile：同一作用域内更新许可；许可撤销立即失效授权。 */
  reconcile(scopeId: string, eligible: boolean): { enabled: boolean; revoked: boolean } {
    const scopeChanged = this.scopeId !== scopeId;
    if (scopeChanged) {
      this.scopeId = scopeId;
      this.intent = false;
      this.bridgeConfirmed = true;
      this.revoke();
    }
    const wasEligible = this.eligible;
    this.eligible = eligible;
    if (!eligible || scopeChanged) {
      if (this.attachGrant !== undefined || this.evaluateGeneration !== undefined || wasEligible !== eligible) {
        this.revoke();
      }
      this.intent = false;
    }
    return { enabled: this.canDeclare(), revoked: !eligible || scopeChanged };
  }

  setIntent(enabled: boolean): boolean {
    this.intent = enabled;
    if (!enabled) this.revoke();
    else this.generation += 1;
    return this.canDeclare();
  }

  /** check：仅在当前作用域已 reconcile 且宿主策略仍允许时返回 true。 */
  check(scopeId: string): boolean {
    return this.bridgeConfirmed && this.scopeId === scopeId && this.eligible && this.intent;
  }

  canDeclare(): boolean {
    return this.bridgeConfirmed && this.eligible && this.intent;
  }

  authorizeAttach(authorization: AttachAuthorization): void {
    this.attachGrant = authorization;
  }

  consumeAttach(key: { owner: string; scopeId: string; profile: string; generation: number; targetKey: string }): boolean {
    const grant = this.attachGrant;
    if (grant === undefined) return false;
    if (
      grant.owner !== key.owner ||
      grant.scopeId !== key.scopeId ||
      grant.profile !== key.profile ||
      grant.generation !== key.generation ||
      grant.targetKey !== key.targetKey
    ) {
      return false;
    }
    this.attachGrant = undefined;
    return true;
  }

  authorizeEvaluate(generation: number): void {
    this.evaluateGeneration = generation;
  }

  canEvaluate(generation: number): boolean {
    return this.evaluateGeneration === generation;
  }

  /** 授权撤销：attach 一次性授权与 evaluate 代际授权同时失效。 */
  revoke(): void {
    this.attachGrant = undefined;
    this.evaluateGeneration = undefined;
    this.generation += 1;
  }

  reset(): void {
    this.scopeId = undefined;
    this.bridgeConfirmed = false;
    this.eligible = false;
    this.intent = false;
    this.revoke();
  }
}

export function matchesPreauthorization(
  entry: {
    action: "attach" | "evaluate";
    workspaceRoot: string;
    profile: string;
    expiresAt: string;
    targetIdentity?: ProcessIdentityConfig;
    listenerIdentity?: ProcessIdentityConfig;
    connectionRef?: string;
  },
  context: PreauthorizationContext,
): boolean {
  if (entry.action !== "attach" && entry.action !== "evaluate") return false;
  if (entry.workspaceRoot !== context.workspaceRoot) return false;
  if (entry.profile !== context.profile) return false;
  const expires = Date.parse(entry.expiresAt);
  if (!Number.isFinite(expires) || expires <= context.now) return false;
  if (!identityMatches(entry.targetIdentity, context.target)) return false;
  if (context.listener !== undefined && !identityMatches(entry.listenerIdentity, context.listener)) return false;
  if (entry.connectionRef !== undefined && entry.connectionRef !== context.connectionRef) return false;
  return true;
}

export function identityKey(identity: ProcessIdentityConfig | undefined): string | undefined {
  if (identity === undefined) return undefined;
  return `${identity.uid}:${identity.pid}:${identity.startIdentity}`;
}

function identityMatches(expected: ProcessIdentityConfig | undefined, actual: ProcessIdentityConfig): boolean {
  if (expected === undefined) return false;
  return (
    expected.uid === actual.uid && expected.pid === actual.pid && expected.startIdentity === actual.startIdentity
  );
}
