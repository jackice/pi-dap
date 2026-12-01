import { randomUUID } from "node:crypto";
import type { SessionIdentity } from "./types.js";

export type HandleKind = "frame" | "scope" | "variable" | "evaluate";

interface HandleRecord {
  kind: HandleKind;
  rawReference: number;
  rawFrameId?: number;
  binding: SessionIdentity;
  stopEpoch: number;
  referenceRevision: number;
  targetId?: string;
}

export type HandleResolution =
  | { ok: true; record: HandleRecord }
  | { ok: false; code: "E_STALE_HANDLE"; message: string };

export const MAX_HANDLES_PER_STOP = 2048;

/** Opaque handle store：绑定 owner/session/generation/stop epoch/引用修订号。 */
export class HandleStore {
  private readonly handles = new Map<string, HandleRecord>();
  private revision = 0;
  private epoch = -1;
  private countInEpoch = 0;
  private overflowed = false;

  get referenceRevision(): number {
    return this.revision;
  }

  get stopEpoch(): number {
    return this.epoch;
  }

  beginStop(epoch: number): void {
    if (epoch !== this.epoch) {
      this.handles.clear();
      this.epoch = epoch;
      this.countInEpoch = 0;
      this.overflowed = false;
      this.revision += 1;
    }
  }

  /** 恢复执行或 invalidated：旧引用一律失效。 */
  invalidate(): void {
    this.handles.clear();
    this.countInEpoch = 0;
    this.overflowed = false;
    this.revision += 1;
  }

  /** 返回 undefined 表示本轮 handle 配额已满，调用方需返回 partial。 */
  issue(
    kind: HandleKind,
    rawReference: number,
    binding: SessionIdentity,
    rawFrameId?: number,
    targetId?: string,
  ): string | undefined {
    if (this.countInEpoch >= MAX_HANDLES_PER_STOP) {
      this.overflowed = true;
      return undefined;
    }
    const token = randomUUID();
    this.handles.set(token, {
      kind,
      rawReference,
      ...(rawFrameId === undefined ? {} : { rawFrameId }),
      binding,
      ...(targetId === undefined ? {} : { targetId }),
      stopEpoch: this.epoch,
      referenceRevision: this.revision,
    });
    this.countInEpoch += 1;
    return token;
  }

  resolve(token: string, binding: SessionIdentity, kinds: readonly HandleKind[]): HandleResolution {
    const record = this.handles.get(token);
    if (record === undefined) return { ok: false, code: "E_STALE_HANDLE", message: "unknown or expired handle" };
    if (
      record.binding.owner !== binding.owner ||
      record.binding.id !== binding.id ||
      record.binding.generation !== binding.generation
    ) {
      return { ok: false, code: "E_STALE_HANDLE", message: "handle belongs to another session generation" };
    }
    if (record.stopEpoch !== this.epoch || record.referenceRevision !== this.revision) {
      return { ok: false, code: "E_STALE_HANDLE", message: "handle expired after execution resumed" };
    }
    if (!kinds.includes(record.kind)) {
      return { ok: false, code: "E_STALE_HANDLE", message: `handle is a ${record.kind}, not ${kinds.join("/")}` };
    }
    return { ok: true, record };
  }

  get size(): number {
    return this.handles.size;
  }

  get overflow(): boolean {
    return this.overflowed;
  }

  clear(): void {
    this.handles.clear();
    this.countInEpoch = 0;
    this.overflowed = false;
    this.revision += 1;
  }
}
