import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export async function canonicalize(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

export function isInside(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function displayPath(root: string, target: string): string {
  const rel = relative(root, target);
  return rel === "" ? "." : rel.split(sep).join("/");
}

export interface RawPathMapping {
  debugPrefix: string;
  localRoot: string;
}

export interface CompiledPathMapping {
  toRemote(localPath: string): string | undefined;
  toLocal(remotePath: string): string | undefined;
}

export type MappingCompileResult =
  | { ok: true; mapping: CompiledPathMapping; rules: number }
  | { ok: false; code: "E_SOURCE_MAPPING"; message: string };

export const MAX_PATH_MAPPINGS = 16;

/** 编译源码路径映射：按路径分段最长前缀优先，拒绝越界与重复前缀。 */
export async function compilePathMappings(
  workspaceRoot: string,
  raw: readonly RawPathMapping[],
): Promise<MappingCompileResult> {
  if (raw.length > MAX_PATH_MAPPINGS) {
    return { ok: false, code: "E_SOURCE_MAPPING", message: `at most ${MAX_PATH_MAPPINGS} path mappings are allowed` };
  }
  const canonicalRoot = (await canonicalize(workspaceRoot)) ?? workspaceRoot;
  const rules: Array<{ debugPrefix: string; localRoot: string }> = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    const debugPrefix = normalizePrefix(entry.debugPrefix);
    if (debugPrefix === undefined) {
      return { ok: false, code: "E_SOURCE_MAPPING", message: `invalid debugPrefix: ${entry.debugPrefix}` };
    }
    if (seen.has(debugPrefix)) {
      return { ok: false, code: "E_SOURCE_MAPPING", message: `duplicate debugPrefix: ${debugPrefix}` };
    }
    seen.add(debugPrefix);
    const resolved = await canonicalize(resolve(workspaceRoot, entry.localRoot));
    if (resolved === undefined || !isInside(resolved, canonicalRoot)) {
      return { ok: false, code: "E_SOURCE_MAPPING", message: `localRoot escapes the workspace: ${entry.localRoot}` };
    }
    rules.push({ debugPrefix, localRoot: resolved });
  }
  rules.sort((a, b) => b.debugPrefix.length - a.debugPrefix.length);
  return {
    ok: true,
    rules: rules.length,
    mapping: {
      toRemote(localPath) {
        for (const rule of rules) {
          if (isInside(localPath, rule.localRoot)) {
            const rest = relative(rule.localRoot, localPath).split(sep).join("/");
            return rest.length === 0 ? rule.debugPrefix : joinPortable(rule.debugPrefix, rest);
          }
        }
        return undefined;
      },
      toLocal(remotePath) {
        const normalized = normalizeRemote(remotePath);
        for (const rule of rules) {
          if (normalized === rule.debugPrefix) return rule.localRoot;
          const prefix = rule.debugPrefix.endsWith("/") ? rule.debugPrefix : `${rule.debugPrefix}/`;
          if (normalized.startsWith(prefix)) {
            const rest = normalized.slice(prefix.length);
            if (rest.split("/").some((segment) => segment === "..")) return undefined;
            return resolve(rule.localRoot, rest);
          }
        }
        return undefined;
      },
    },
  };
}

function normalizePrefix(value: string): string | undefined {
  if (value.length === 0) return undefined;
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) return undefined;
  if (value.includes("$(") || value.includes("${")) return undefined;
  const normalized = value.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.length === 0) return "/";
  if (normalized.split("/").some((segment) => segment === "..")) return undefined;
  return normalized;
}

function normalizeRemote(value: string): string {
  const withoutScheme = value.startsWith("file://") ? decodeURIComponent(value.slice("file://".length)) : value;
  return withoutScheme.replace(/\\/g, "/").replace(/\/+$/, "");
}

function joinPortable(prefix: string, rest: string): string {
  return prefix === "/" ? `/${rest}` : `${prefix}/${rest}`;
}
