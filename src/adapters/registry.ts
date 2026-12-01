export type AdapterId = "python" | "go" | "rust" | "node" | "java";
export type AdapterLanguage = "python" | "go" | "rust" | "javascript" | "typescript" | "java";
export type ConnectMode = "stdio" | "tcp";

export interface PathRule {
  debugPrefix: string;
  localRoot: string;
}

export interface LaunchRequest {
  program: string;
  args: readonly string[];
  cwd: string;
  stopOnEntry: boolean;
  pathMappings: readonly PathRule[];
  java?: {
    mainClass?: string;
    classPaths?: readonly string[];
    modulePaths?: readonly string[];
    sourcePaths?: readonly string[];
  };
}

export interface AttachRequest {
  host: string;
  port: number;
  pathMappings: readonly PathRule[];
  cwd: string;
  /** PID attach（P1）；存在时不使用 host/port。 */
  pid?: number;
  sourcePaths?: readonly string[];
  /** true 时由 adapter 监听固定端口，目标侧主动 connect；false 时连接已存在的监听。 */
  listen?: boolean;
}

export interface AdapterDescriptor {
  readonly id: AdapterId;
  readonly languages: readonly AdapterLanguage[];
  readonly extensions: readonly string[];
  readonly connectMode: ConnectMode;
  /** 候选启动命令，按顺序尝试。 */
  readonly commands: readonly (readonly string[])[];
  /** TCP adapter 的参数生成：port 由 adapter 自己绑定（0）或由受控选择提供。 */
  tcpArgs?(args: readonly string[], port: number): string[];
  /** 客户端能力声明：只有实测需要的 adapter 才声明反向请求支持。 */
  readonly clientCapabilities?: Readonly<Record<string, boolean>>;
  launchArguments(request: LaunchRequest): Record<string, unknown>;
  /** attach 的 P0 支持状态；P1 语言返回 unsupported 由上层拒绝。 */
  attachArguments?(request: AttachRequest): Record<string, unknown>;
  attachSupported: boolean;
  /** adapter 启动日志中声明 endpoint 的解析结果由上层处理。 */
  readonly endpointLogPattern?: RegExp;
}

const DEBUGPY_MAPPINGS = (rules: readonly PathRule[]): unknown[] =>
  rules.map((rule) => ({ localRoot: rule.localRoot, remoteRoot: rule.debugPrefix }));

const DELVE_MAPPINGS = (rules: readonly PathRule[]): unknown[] =>
  rules.map((rule) => ({ from: rule.localRoot, to: rule.debugPrefix }));

const LLDB_MAPPINGS = (rules: readonly PathRule[]): unknown[] =>
  rules.map((rule) => ({ source: rule.debugPrefix, destination: rule.localRoot }));

export const PYTHON_ADAPTER: AdapterDescriptor = {
  id: "python",
  languages: ["python"],
  extensions: [".py", ".pyi"],
  connectMode: "stdio",
  commands: [
    ["python3", "-m", "debugpy.adapter"],
    ["python", "-m", "debugpy.adapter"],
  ],
  attachSupported: true,
  launchArguments: (request) => ({
    request: "launch",
    program: request.program,
    args: [...request.args],
    cwd: request.cwd,
    stopOnEntry: request.stopOnEntry,
    justMyCode: false,
    console: "internalConsole",
    subProcess: false,
    pathMappings: DEBUGPY_MAPPINGS(request.pathMappings),
  }),
  attachArguments: (request) => ({
    request: "attach",
    ...(request.listen === true
      ? { listen: { host: request.host, port: request.port } }
      : { connect: { host: request.host, port: request.port } }),
    justMyCode: false,
    pathMappings: DEBUGPY_MAPPINGS(request.pathMappings),
  }),
};

export const GO_ADAPTER: AdapterDescriptor = {
  id: "go",
  languages: ["go"],
  extensions: [".go"],
  connectMode: "tcp",
  commands: [["dlv", "dap"]],
  tcpArgs: (args, port) => [...args, `--listen=127.0.0.1:${port}`],
  attachSupported: true,
  attachArguments: (request) => ({
    request: "attach",
    mode: "local",
    ...(request.pid === undefined ? {} : { processId: request.pid, pid: request.pid }),
    substitutePath: DELVE_MAPPINGS(request.pathMappings),
  }),
  endpointLogPattern: /DAP server listening at:?\s*(127\.0\.0\.1|\[::1\]|localhost):(\d+)/i,
  launchArguments: (request) => ({
    request: "launch",
    mode: "debug",
    program: request.program,
    args: [...request.args],
    cwd: request.cwd,
    stopOnEntry: request.stopOnEntry,
    substitutePath: DELVE_MAPPINGS(request.pathMappings),
  }),
};

export const RUST_ADAPTER: AdapterDescriptor = {
  id: "rust",
  languages: ["rust"],
  extensions: [".rs"],
  connectMode: "stdio",
  commands: [["lldb-dap"]],
  attachSupported: true,
  attachArguments: (request) => ({
    request: "attach",
    ...(request.pid === undefined ? {} : { pid: request.pid }),
    sourceMap: LLDB_MAPPINGS(request.pathMappings),
  }),
  launchArguments: (request) => ({
    request: "launch",
    program: request.program,
    args: [...request.args],
    cwd: request.cwd,
    stopOnEntry: request.stopOnEntry,
    sourceMap: LLDB_MAPPINGS(request.pathMappings),
  }),
};

export const NODE_ADAPTER: AdapterDescriptor = {
  id: "node",
  languages: ["javascript", "typescript"],
  extensions: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"],
  connectMode: "tcp",
  commands: [["js-debug-adapter"]],
  tcpArgs: (args, port) => [...args, String(port), "127.0.0.1"],
  attachSupported: true,
  attachArguments: (request) => ({
    request: "attach",
    type: "pwa-node",
    address: request.host,
    port: request.port,
    sourceMaps: true,
    resolveSourceMapLocations: ["**", "!**/node_modules/**"],
  }),
  clientCapabilities: { supportsStartDebuggingRequest: true },
  endpointLogPattern: /Debug server listening at\s+.*?:(\d+)/i,
  launchArguments: (request) => ({
    request: "launch",
    type: "pwa-node",
    program: request.program,
    args: [...request.args],
    cwd: request.cwd,
    stopOnEntry: request.stopOnEntry,
    console: "internalConsole",
    sourceMaps: true,
    autoAttachChildProcesses: true,
    resolveSourceMapLocations: ["**", "!**/node_modules/**"],
  }),
};

export const ADAPTERS: Readonly<Record<AdapterId, AdapterDescriptor>> = {
  python: PYTHON_ADAPTER,
  go: GO_ADAPTER,
  rust: RUST_ADAPTER,
  node: NODE_ADAPTER,
  java: {
    id: "java",
    languages: ["java"],
    extensions: [".java"],
    connectMode: "tcp",
    commands: [],
    attachSupported: true,
    attachArguments: (request) => ({
      request: "attach",
      hostName: request.host,
      port: request.port,
      ...(request.sourcePaths === undefined ? {} : { sourcePaths: [...request.sourcePaths] }),
    }),
    launchArguments: (request) => ({
      request: "launch",
      ...(request.java?.mainClass === undefined ? {} : { mainClass: request.java.mainClass }),
      ...(request.java?.classPaths === undefined ? {} : { classPaths: [...request.java.classPaths] }),
      ...(request.java?.modulePaths === undefined ? {} : { modulePaths: [...request.java.modulePaths] }),
      ...(request.java?.sourcePaths === undefined ? {} : { sourcePaths: [...request.java.sourcePaths] }),
      cwd: request.cwd,
      ...(request.args.length === 0 ? {} : { args: [...request.args] }),
      stopOnEntry: request.stopOnEntry,
      console: "internalConsole",
    }),
  },
};

const EXTENSION_MAP: ReadonlyMap<string, AdapterId> = new Map(
  Object.values(ADAPTERS).flatMap((adapter) => adapter.extensions.map((extension) => [extension, adapter.id] as const)),
);

export function detectAdapter(filePath: string): AdapterId | undefined {
  const lower = filePath.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot === -1) return undefined;
  return EXTENSION_MAP.get(lower.slice(dot));
}

export function normalizeAdapterId(value: string): AdapterId | undefined {
  if (value === "javascript" || value === "typescript" || value === "js" || value === "ts" || value === "node") return "node";
  if (value === "python" || value === "go" || value === "rust" || value === "java") return value;
  return undefined;
}

export function adapterFor(id: AdapterId): AdapterDescriptor {
  return ADAPTERS[id];
}
