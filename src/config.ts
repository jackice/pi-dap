import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AdapterId } from "./adapters/registry.js";
import { normalizeAdapterId } from "./adapters/registry.js";
import { isRecord } from "./core/guards.js";

export interface RawPathMapping {
  debugPrefix: string;
  localRoot: string;
}

export interface AdapterOverride {
  command: string[];
  env?: Record<string, string>;
}

export interface LaunchProfile {
  request: "launch";
  adapter: AdapterId;
  program?: string;
  args?: string[];
  cwd?: string;
  pathMappings?: RawPathMapping[];
  mainClass?: string;
  classPaths?: string[];
  modulePaths?: string[];
  sourcePaths?: string[];
}

export interface JavaConfig {
  jdtlsHome?: string;
  javaDebugPlugin?: string;
  javaHome?: string;
  dataDir?: string;
  vmArgs?: string[];
}

export interface ProcessIdentityConfig {
  uid: number;
  pid: number;
  startIdentity: string;
}

export interface AttachProfile {
  request: "attach";
  adapter: AdapterId;
  host?: string;
  port?: number;
  /** PID attach；与 host/port 二选一。 */
  pid?: number;
  /** 受控 attach：目标侧主动连接到 adapter 固定监听端口。 */
  listen?: boolean;
  pathMappings?: RawPathMapping[];
  targetIdentity?: ProcessIdentityConfig;
  listenerIdentity?: ProcessIdentityConfig;
  connectionRef?: string;
  sourcePaths?: string[];
}

export type Profile = LaunchProfile | AttachProfile;

export interface Preauthorization {
  action: "attach" | "evaluate";
  workspaceRoot: string;
  profile: string;
  expiresAt: string;
  targetIdentity?: ProcessIdentityConfig;
  listenerIdentity?: ProcessIdentityConfig;
  connectionRef?: string;
}

export interface DapConfig {
  enabled?: boolean;
  version?: number;
  ui?: "auto" | "text";
  idleTimeoutMs?: number;
  startupTimeoutMs?: number;
  masonBin?: string;
  java?: JavaConfig;
  adapters?: Partial<Record<AdapterId, AdapterOverride>>;
  profiles?: Record<string, Profile>;
  preauthorizations?: Preauthorization[];
}

export interface ConfigDiagnostic {
  path: string;
  message: string;
}

export interface LoadedConfig {
  config: DapConfig;
  diagnostics: ConfigDiagnostic[];
  exists: boolean;
}

export const MAX_STARTUP_TIMEOUT_MS = 120_000;
export const DEFAULT_STARTUP_TIMEOUT_MS = 45_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60_000;

export function dapConfigPath(agentDir: string): string {
  return join(agentDir, "dap.json");
}

/** 只读取生效 agentDir 下的用户级 dap.json，不读取项目级配置。 */
export async function loadUserConfig(agentDir: string): Promise<LoadedConfig> {
  const path = dapConfigPath(agentDir);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isMissing(error)) return { config: {}, diagnostics: [], exists: false };
    return { config: {}, diagnostics: [{ path, message: "cannot read dap.json" }], exists: false };
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { config: {}, diagnostics: [{ path, message: "dap.json is not valid JSON" }], exists: true };
  }
  const { config, diagnostics } = parseConfig(value);
  return { config, diagnostics: diagnostics.map((message) => ({ path, message })), exists: true };
}

export function parseConfig(value: unknown): { config: DapConfig; diagnostics: string[] } {
  const diagnostics: string[] = [];
  const config: DapConfig = {};
  if (!isRecord(value)) return { config, diagnostics: ["dap.json root must be an object"] };

  if (value.enabled !== undefined) {
    if (typeof value.enabled === "boolean") config.enabled = value.enabled;
    else diagnostics.push("enabled must be a boolean");
  }
  if (value.version !== undefined) {
    if (typeof value.version === "number" && Number.isInteger(value.version)) config.version = value.version;
    else diagnostics.push("version must be an integer");
  }
  if (value.ui !== undefined) {
    if (value.ui === "auto" || value.ui === "text") config.ui = value.ui;
    else diagnostics.push('ui must be "auto" or "text"');
  }
  const idle = readPositiveInt(value.idleTimeoutMs, 60_000, 24 * 60 * 60_000);
  if (idle !== undefined) config.idleTimeoutMs = idle;
  else if (value.idleTimeoutMs !== undefined) diagnostics.push("idleTimeoutMs is out of range");
  const startup = readPositiveInt(value.startupTimeoutMs, 1_000, MAX_STARTUP_TIMEOUT_MS);
  if (startup !== undefined) config.startupTimeoutMs = startup;
  else if (value.startupTimeoutMs !== undefined) diagnostics.push("startupTimeoutMs is out of range");
  if (typeof value.masonBin === "string" && value.masonBin.length > 0) config.masonBin = value.masonBin;
  if (isRecord(value.java)) {
    const java: JavaConfig = {};
    for (const key of ["jdtlsHome", "javaDebugPlugin", "javaHome", "dataDir"] as const) {
      if (typeof value.java[key] === "string" && value.java[key].length > 0) java[key] = value.java[key] as string;
    }
    if (isStringArray(value.java.vmArgs)) java.vmArgs = value.java.vmArgs;
    config.java = java;
  } else if (value.java !== undefined) {
    diagnostics.push("java must be an object");
  }

  const adapters: DapConfig["adapters"] = {};
  if (isRecord(value.adapters)) {
    for (const [key, entry] of Object.entries(value.adapters)) {
      const id = normalizeAdapterId(key);
      if (id === undefined) {
        diagnostics.push(`adapters.${key}: unknown adapter`);
        continue;
      }
      if (!isRecord(entry) || !isStringArray(entry.command) || entry.command.length === 0) {
        diagnostics.push(`adapters.${key}: command must be a non-empty string array`);
        continue;
      }
      const env = readStringRecord(entry.env);
      adapters[id] = { command: entry.command, ...(env === undefined ? {} : { env }) };
    }
    if (Object.keys(adapters).length > 0) config.adapters = adapters;
  } else if (value.adapters !== undefined) {
    diagnostics.push("adapters must be an object");
  }

  const profiles: Record<string, Profile> = {};
  if (isRecord(value.profiles)) {
    for (const [name, entry] of Object.entries(value.profiles)) {
      const parsed = parseProfile(name, entry, diagnostics);
      if (parsed !== undefined) profiles[name] = parsed;
    }
    if (Object.keys(profiles).length > 0) config.profiles = profiles;
  } else if (value.profiles !== undefined) {
    diagnostics.push("profiles must be an object");
  }

  if (Array.isArray(value.preauthorizations)) {
    const entries: Preauthorization[] = [];
    for (const [index, entry] of value.preauthorizations.entries()) {
      const parsed = parsePreauthorization(index, entry, diagnostics);
      if (parsed !== undefined) entries.push(parsed);
    }
    if (entries.length > 0) config.preauthorizations = entries;
  } else if (value.preauthorizations !== undefined) {
    diagnostics.push("preauthorizations must be an array");
  }

  return { config, diagnostics };
}

function parseProfile(name: string, value: unknown, diagnostics: string[]): Profile | undefined {
  if (!isRecord(value)) {
    diagnostics.push(`profiles.${name} must be an object`);
    return undefined;
  }
  const adapter = typeof value.adapter === "string" ? normalizeAdapterId(value.adapter) : undefined;
  if (adapter === undefined) {
    diagnostics.push(`profiles.${name}: adapter is required`);
    return undefined;
  }
  const request = value.request;
  if (request !== "launch" && request !== "attach") {
    diagnostics.push(`profiles.${name}: request must be launch or attach`);
    return undefined;
  }
  const pathMappings = parsePathMappings(name, value.pathMappings, diagnostics);
  if (request === "launch") {
    if (value.program !== undefined && typeof value.program !== "string") {
      diagnostics.push(`profiles.${name}: program must be a string`);
      return undefined;
    }
    if (value.args !== undefined && !isStringArray(value.args)) {
      diagnostics.push(`profiles.${name}: args must be a string array`);
      return undefined;
    }
    if (value.cwd !== undefined && typeof value.cwd !== "string") {
      diagnostics.push(`profiles.${name}: cwd must be a string`);
      return undefined;
    }
    if (value.mainClass !== undefined && typeof value.mainClass !== "string") {
      diagnostics.push(`profiles.${name}: mainClass must be a string`);
      return undefined;
    }
    if (value.classPaths !== undefined && !isStringArray(value.classPaths)) {
      diagnostics.push(`profiles.${name}: classPaths must be a string array`);
      return undefined;
    }
    if (value.modulePaths !== undefined && !isStringArray(value.modulePaths)) {
      diagnostics.push(`profiles.${name}: modulePaths must be a string array`);
      return undefined;
    }
    if (value.sourcePaths !== undefined && !isStringArray(value.sourcePaths)) {
      diagnostics.push(`profiles.${name}: sourcePaths must be a string array`);
      return undefined;
    }
    return {
      request: "launch",
      adapter,
      ...(value.program === undefined ? {} : { program: value.program }),
      ...(value.args === undefined ? {} : { args: value.args }),
      ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
      ...(value.mainClass === undefined ? {} : { mainClass: value.mainClass }),
      ...(value.classPaths === undefined ? {} : { classPaths: value.classPaths }),
      ...(value.modulePaths === undefined ? {} : { modulePaths: value.modulePaths }),
      ...(value.sourcePaths === undefined ? {} : { sourcePaths: value.sourcePaths }),
      ...(pathMappings === undefined ? {} : { pathMappings }),
    };
  }
  const pid = Number.isInteger(value.pid) && (value.pid as number) > 0 ? (value.pid as number) : undefined;
  if (pid === undefined && (typeof value.host !== "string" || !Number.isInteger(value.port))) {
    diagnostics.push(`profiles.${name}: attach requires host+port or pid`);
    return undefined;
  }
  if (pid !== undefined && (value.host !== undefined || value.port !== undefined)) {
    diagnostics.push(`profiles.${name}: attach pid is mutually exclusive with host/port`);
    return undefined;
  }
  const targetIdentity = parseIdentity(value.targetIdentity);
  const listenerIdentity = parseIdentity(value.listenerIdentity);
  const connectionRef = typeof value.connectionRef === "string" ? value.connectionRef : undefined;
  if (value.sourcePaths !== undefined && !isStringArray(value.sourcePaths)) {
    diagnostics.push(`profiles.${name}: sourcePaths must be a string array`);
    return undefined;
  }
  return {
    request: "attach",
    adapter,
    ...(pid === undefined ? { host: value.host as string, port: value.port as number } : { pid }),
    ...(value.listen === true ? { listen: true } : {}),
    ...(pathMappings === undefined ? {} : { pathMappings }),
    ...(targetIdentity === undefined ? {} : { targetIdentity }),
    ...(listenerIdentity === undefined ? {} : { listenerIdentity }),
    ...(connectionRef === undefined ? {} : { connectionRef }),
    ...(value.sourcePaths === undefined ? {} : { sourcePaths: value.sourcePaths }),
  };
}

function parsePathMappings(
  name: string,
  value: unknown,
  diagnostics: string[],
): RawPathMapping[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 16) {
    diagnostics.push(`profiles.${name}: pathMappings must be an array of at most 16 entries`);
    return undefined;
  }
  const mappings: RawPathMapping[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.debugPrefix !== "string" || typeof entry.localRoot !== "string") {
      diagnostics.push(`profiles.${name}: invalid pathMappings entry`);
      return undefined;
    }
    mappings.push({ debugPrefix: entry.debugPrefix, localRoot: entry.localRoot });
  }
  return mappings;
}

function parsePreauthorization(index: number, value: unknown, diagnostics: string[]): Preauthorization | undefined {
  if (!isRecord(value)) {
    diagnostics.push(`preauthorizations[${index}] must be an object`);
    return undefined;
  }
  if (value.action !== "attach" && value.action !== "evaluate") {
    diagnostics.push(`preauthorizations[${index}]: action must be attach or evaluate`);
    return undefined;
  }
  if (typeof value.workspaceRoot !== "string" || typeof value.profile !== "string" || typeof value.expiresAt !== "string") {
    diagnostics.push(`preauthorizations[${index}]: workspaceRoot, profile and expiresAt are required`);
    return undefined;
  }
  const expires = Date.parse(value.expiresAt);
  if (!Number.isFinite(expires)) {
    diagnostics.push(`preauthorizations[${index}]: expiresAt must be a UTC timestamp`);
    return undefined;
  }
  const targetIdentity = parseIdentity(value.targetIdentity);
  const listenerIdentity = parseIdentity(value.listenerIdentity);
  const connectionRef = typeof value.connectionRef === "string" ? value.connectionRef : undefined;
  return {
    action: value.action,
    workspaceRoot: value.workspaceRoot,
    profile: value.profile,
    expiresAt: value.expiresAt,
    ...(targetIdentity === undefined ? {} : { targetIdentity }),
    ...(listenerIdentity === undefined ? {} : { listenerIdentity }),
    ...(connectionRef === undefined ? {} : { connectionRef }),
  };
}

function parseIdentity(value: unknown): ProcessIdentityConfig | undefined {
  if (!isRecord(value)) return undefined;
  if (!Number.isInteger(value.uid) || !Number.isInteger(value.pid) || typeof value.startIdentity !== "string") {
    return undefined;
  }
  return { uid: value.uid as number, pid: value.pid as number, startIdentity: value.startIdentity };
}

function readPositiveInt(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
  if (value < min || value > max) return undefined;
  return value;
}

function readStringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") return undefined;
    result[key] = entry;
  }
  return result;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isMissing(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}
