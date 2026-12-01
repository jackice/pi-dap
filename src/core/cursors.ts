import { randomUUID } from "node:crypto";
import { CURSOR_TTL_MS } from "./result.js";
import type { DebugAction } from "./types.js";

export interface CursorBinding {
  owner: string;
  session: string;
  generation: number;
  action: DebugAction;
  object: string;
  stopEpoch?: number;
  referenceRevision?: number;
}

export interface CursorRecord extends CursorBinding {
  offset: number;
  createdAt: number;
}

export type CursorResolution =
  | { ok: true; record: CursorRecord }
  | { ok: false; code: "E_CURSOR" | "E_STALE_CURSOR"; message: string };

/** 分页 cursor：绑定会话代际、action、分页对象和可选 stop epoch。 */
export class CursorStore {
  private readonly ttlMs: number;
  private readonly cursors = new Map<string, CursorRecord>();

  constructor(ttlMs = CURSOR_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  issue(binding: CursorBinding, offset: number): string {
    this.prune();
    const token = randomUUID();
    this.cursors.set(token, { ...binding, offset, createdAt: Date.now() });
    return token;
  }

  resolve(
    token: string,
    expected: Pick<CursorBinding, "owner" | "session" | "generation" | "action" | "object"> &
      Partial<Pick<CursorBinding, "stopEpoch" | "referenceRevision">>,
  ): CursorResolution {
    const record = this.cursors.get(token);
    if (record === undefined) return { ok: false, code: "E_CURSOR", message: "unknown or expired cursor" };
    if (Date.now() - record.createdAt > this.ttlMs) {
      this.cursors.delete(token);
      return { ok: false, code: "E_CURSOR", message: "cursor expired" };
    }
    if (
      record.owner !== expected.owner ||
      record.session !== expected.session ||
      record.generation !== expected.generation ||
      record.action !== expected.action ||
      record.object !== expected.object
    ) {
      return { ok: false, code: "E_CURSOR", message: "cursor belongs to a different query" };
    }
    if (expected.stopEpoch !== undefined && record.stopEpoch !== expected.stopEpoch) {
      return { ok: false, code: "E_STALE_CURSOR", message: "cursor belongs to an earlier stop" };
    }
    if (expected.referenceRevision !== undefined && record.referenceRevision !== expected.referenceRevision) {
      return { ok: false, code: "E_STALE_CURSOR", message: "cursor belongs to an earlier reference state" };
    }
    return { ok: true, record };
  }

  clearSession(session: string): void {
    for (const [token, record] of this.cursors) if (record.session === session) this.cursors.delete(token);
  }

  clear(): void {
    this.cursors.clear();
  }

  get size(): number {
    return this.cursors.size;
  }

  private prune(): void {
    const now = Date.now();
    for (const [token, record] of this.cursors) {
      if (now - record.createdAt > this.ttlMs) this.cursors.delete(token);
    }
  }
}
