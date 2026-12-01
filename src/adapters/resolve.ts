import { access, constants, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import type { AdapterId } from "./registry.js";
import { adapterFor } from "./registry.js";
import type { AdapterOverride } from "../config.js";

export interface ResolvedAdapter {
  id: AdapterId;
  command: string[];
  source: "config" | "path" | "mason";
}

export interface ResolverOptions {
  env?: NodeJS.ProcessEnv;
  overrides?: Partial<Record<AdapterId, AdapterOverride>>;
  masonBin?: string;
  cacheTtlMs?: number;
  pathDirs?: string[];
}

interface CacheEntry {
  value: ResolvedAdapter | undefined;
  expires: number;
}

const DEFAULT_TTL_MS = 60_000;

/** Adapter 发现：用户配置 → PATH → Mason；60s 缓存，显式 reload 清除。 */
export class AdapterResolver {
  private readonly env: NodeJS.ProcessEnv;
  private readonly overrides: Partial<Record<AdapterId, AdapterOverride>>;
  private readonly masonBin: string | undefined;
  private readonly ttlMs: number;
  private readonly pathDirs: string[];
  private readonly cache = new Map<AdapterId, CacheEntry>();

  constructor(options: ResolverOptions = {}) {
    this.env = options.env ?? process.env;
    this.overrides = options.overrides ?? {};
    this.masonBin = options.masonBin;
    this.ttlMs = options.cacheTtlMs ?? DEFAULT_TTL_MS;
    this.pathDirs = options.pathDirs ?? (this.env.PATH ?? "").split(delimiter).filter((entry) => entry.length > 0);
  }

  async resolve(id: AdapterId): Promise<ResolvedAdapter | undefined> {
    const cached = this.cache.get(id);
    if (cached !== undefined && cached.expires > Date.now()) return cached.value;
    const value = await this.discover(id);
    this.cache.set(id, { value, expires: Date.now() + this.ttlMs });
    return value;
  }

  clear(): void {
    this.cache.clear();
  }

  private async discover(id: AdapterId): Promise<ResolvedAdapter | undefined> {
    const override = this.overrides[id];
    if (override !== undefined && override.command.length > 0) {
      const [binary, ...rest] = override.command;
      if (binary === undefined) return undefined;
      const resolved = await this.locate(binary);
      if (resolved !== undefined) return { id, command: [resolved, ...rest], source: "config" };
      // 用户显式绝对命令即使当前不可执行也保留，让启动阶段给出真实错误。
      if (isAbsolute(binary) || binary.includes("/")) return { id, command: [binary, ...rest], source: "config" };
      return undefined;
    }
    const descriptor = adapterFor(id);
    for (const candidate of descriptor.commands) {
      const [binary, ...rest] = candidate;
      if (binary === undefined) continue;
      const resolved = await this.locate(binary);
      if (resolved !== undefined) return { id, command: [resolved, ...rest], source: "path" };
    }
    if (this.masonBin !== undefined) {
      for (const candidate of descriptor.commands) {
        const [binary, ...rest] = candidate;
        if (binary === undefined) continue;
        const path = join(this.masonBin, binary);
        if (await isExecutable(path)) return { id, command: [path, ...rest], source: "mason" };
      }
    }
    return undefined;
  }

  private async locate(binary: string): Promise<string | undefined> {
    if (binary.includes("/")) return (await isExecutable(binary)) ? binary : undefined;
    for (const dir of this.pathDirs) {
      const candidate = join(dir, binary);
      if (await isExecutable(candidate)) return candidate;
    }
    return undefined;
  }
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
