export const SESSION_RING_BYTES = 128 * 1024;
export const DEFAULT_OUTPUT_BYTES = 4 * 1024;
export const HARD_OUTPUT_BYTES = 12 * 1024;
export const SOFT_OUTPUT_BYTES = 6 * 1024;
export const VALUE_PREVIEW_CHARS = 512;
export const CURSOR_TTL_MS = 120_000;

export interface BoundedText {
  text: string;
  truncated: boolean;
  originalBytes: number;
}

/** 按 UTF-8 字节上限截断，不产生半个码点。 */
export function boundText(text: string, maxBytes: number): BoundedText {
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) return { text, truncated: false, originalBytes };
  let bytes = 0;
  let out = "";
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += character;
  }
  return { text: out, truncated: true, originalBytes };
}

export function clipValue(text: string, max = VALUE_PREVIEW_CHARS): string {
  const characters = Array.from(text);
  if (characters.length <= max) return text;
  return `${characters.slice(0, max).join("")}…`;
}

export type OutputStream = "stdout" | "stderr" | "console" | "telemetry";

export interface OutputChunk {
  offset: number;
  stream: OutputStream;
  text: string;
}

export interface OutputSlice {
  chunks: OutputChunk[];
  truncated: boolean;
  lost: boolean;
  nextCursor?: string;
  startOffset: number;
  endOffset: number;
  totalBytes: number;
}

interface RingEntry {
  offset: number;
  stream: OutputStream;
  bytes: Buffer;
}

/** 单 session 输出 ring：单调 byte offset、有界内存、旧 cursor 覆盖可见。 */
export class OutputRing {
  private readonly maxBytes: number;
  private entries: RingEntry[] = [];
  private head = 0;
  private bytes = 0;
  private nextOffset = 0;
  private dropped = false;

  constructor(maxBytes = SESSION_RING_BYTES) {
    this.maxBytes = maxBytes;
  }

  append(stream: OutputStream, text: string): void {
    if (text.length === 0) return;
    const bytes = Buffer.from(text, "utf8");
    // 单条超过 ring 时保留尾部，保证最新输出可见。
    const kept = bytes.length > this.maxBytes ? bytes.subarray(bytes.length - this.maxBytes) : bytes;
    const offset = this.nextOffset;
    this.nextOffset += bytes.length;
    if (kept.length < bytes.length) this.dropped = true;
    this.entries.push({ offset: offset + (bytes.length - kept.length), stream, bytes: kept });
    this.bytes += kept.length;
    while (this.bytes > this.maxBytes && this.entries.length > 1) {
      const removed = this.entries[this.head]!;
      this.head += 1;
      this.bytes -= removed.bytes.length;
      this.dropped = true;
    }
    if (this.head > 64 && this.head * 2 > this.entries.length) {
      this.entries = this.entries.slice(this.head);
      this.head = 0;
    }
  }

  get totalBytes(): number {
    return this.nextOffset;
  }

  get startOffset(): number {
    return this.entries.length === 0 ? this.nextOffset : this.entries[this.head]!.offset;
  }

  read(fromOffset: number, maxBytes = DEFAULT_OUTPUT_BYTES): OutputSlice {
    const start = Math.max(0, Math.floor(fromOffset));
    const lost = start < this.startOffset;
    const effectiveStart = lost ? this.startOffset : start;
    const chunks: OutputChunk[] = [];
    let used = 0;
    let endOffset = effectiveStart;
    let truncated = false;
    for (let index = this.head; index < this.entries.length; index += 1) {
      const entry = this.entries[index]!;
      const entryEnd = entry.offset + entry.bytes.length;
      if (entryEnd <= effectiveStart) continue;
      if (used >= maxBytes) {
        truncated = true;
        break;
      }
      const skip = Math.max(0, effectiveStart - entry.offset);
      const allowed = maxBytes - used;
      const slice = entry.bytes.subarray(skip, skip + allowed);
      if (slice.length === 0) continue;
      used += slice.length;
      endOffset = entry.offset + skip + slice.length;
      chunks.push({ offset: entry.offset + skip, stream: entry.stream, text: slice.toString("utf8") });
      if (slice.length < entry.bytes.length - skip) truncated = true;
    }
    return {
      chunks,
      truncated,
      lost,
      ...(truncated ? { nextCursor: String(endOffset) } : {}),
      startOffset: effectiveStart,
      endOffset,
      totalBytes: this.nextOffset,
    };
  }

  get hadDrops(): boolean {
    return this.dropped;
  }
}
