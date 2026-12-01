import type { BreakpointInfo } from "./types.js";

export interface ConfirmedBreakpoints {
  revision: number;
  state: "confirmed" | "unknown";
  breakpoints: BreakpointInfo[];
}

export const MAX_BREAKPOINTS_PER_SESSION = 100;
export const MAX_BREAKPOINTS_PER_FILE = 20;

/** desired/confirmed 断点集合；每次 setBreakpoints 发送文件完整集合。 */
export class BreakpointStore {
  private readonly desired = new Map<string, Set<number>>();
  private readonly confirmed = new Map<string, ConfirmedBreakpoints>();
  private revision = 0;

  get currentRevision(): number {
    return this.revision;
  }

  get totalDesired(): number {
    let total = 0;
    for (const lines of this.desired.values()) total += lines.size;
    return total;
  }

  set(path: string, line: number): { ok: true; lines: number[]; revision: number } | { ok: false; code: string; message: string } {
    const existing = this.desired.get(path) ?? new Set<number>();
    if (!existing.has(line) && this.totalDesired >= MAX_BREAKPOINTS_PER_SESSION) {
      return { ok: false, code: "E_LIMIT", message: `session breakpoint limit is ${MAX_BREAKPOINTS_PER_SESSION}` };
    }
    if (!existing.has(line) && existing.size >= MAX_BREAKPOINTS_PER_FILE) {
      return { ok: false, code: "E_LIMIT", message: `per-file breakpoint limit is ${MAX_BREAKPOINTS_PER_FILE}` };
    }
    existing.add(line);
    this.desired.set(path, existing);
    return { ok: true, lines: sorted(existing), revision: ++this.revision };
  }

  remove(path: string, line: number): { lines: number[]; revision: number } {
    const existing = this.desired.get(path);
    if (existing !== undefined) {
      existing.delete(line);
      if (existing.size === 0) this.desired.delete(path);
    }
    return { lines: sorted(existing ?? new Set<number>()), revision: ++this.revision };
  }

  lines(path: string): number[] {
    return sorted(this.desired.get(path) ?? new Set<number>());
  }

  files(): string[] {
    return [...this.desired.keys()].sort();
  }

  /** 返回本次请求需要发送的文件完整 desired 集合（包括空集合）。 */
  snapshot(path: string): { lines: number[]; revision: number } {
    return { lines: this.lines(path), revision: this.currentRevision };
  }

  /** 只有最新修订号的响应才写入 confirmed；旧响应丢弃。 */
  confirm(path: string, revision: number, breakpoints: BreakpointInfo[], state: "confirmed" | "unknown"): boolean {
    if (revision !== this.revision) return false;
    this.confirmed.set(path, { revision, state, breakpoints });
    return true;
  }

  markUnknown(path: string): void {
    const previous = this.confirmed.get(path);
    this.confirmed.set(path, {
      revision: this.currentRevision,
      state: "unknown",
      breakpoints: previous?.breakpoints ?? [],
    });
  }

  confirmedFor(path: string): ConfirmedBreakpoints | undefined {
    return this.confirmed.get(path);
  }

  confirmedAll(): BreakpointInfo[] {
    return [...this.confirmed.values()].flatMap((entry) => entry.breakpoints);
  }

  replace(raw: Readonly<Record<string, readonly number[]>>): void {
    this.desired.clear();
    for (const [path, lines] of Object.entries(raw)) {
      const unique = [...new Set(lines)].slice(0, MAX_BREAKPOINTS_PER_FILE);
      if (unique.length > 0) this.desired.set(path, new Set(unique));
    }
    this.revision += 1;
  }

  clear(): void {
    this.desired.clear();
    this.confirmed.clear();
    this.revision += 1;
  }
}

function sorted(values: Set<number>): number[] {
  return [...values].sort((a, b) => a - b);
}
