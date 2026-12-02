#!/usr/bin/env node
/**
 * 可配置启用 G2 验收：真实 Pi + 生产宿主 + 本地 faux provider。
 * 用法：HOST=/abs/dap-host-policy.ts node scripts/acceptance/configurable-activation.mjs
 * 证据目录：PI_ACTIVATION_EVIDENCE_DIR（缺省创建独立临时目录并打印）。
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const provider = join(repo, "test/pi/fake-provider.mjs");
const extension = join(repo, "dist/index.js");
const oldHost = join(repo, "test/pi/legacy-host-policy.ts");
const noProtocolHost = join(repo, "test/pi/old-host-policy.mjs");
const host = process.env.HOST ?? process.env.PI_DAP_HOST;
const evidence = process.env.PI_ACTIVATION_EVIDENCE_DIR ?? (await mkdtemp(join(tmpdir(), "pi-dap-activation-")));
await mkdir(evidence, { recursive: true });
if (process.env.PI_ACTIVATION_EVIDENCE_DIR === undefined) console.log(`evidence: ${evidence}`);
if (host === undefined) {
  console.error("HOST must point at the deployed dap-host-policy.ts");
  process.exit(2);
}

const cases = [
  { name: "enabled-host-first", config: true, order: "host-first", role: "main", expectTool: true },
  { name: "enabled-dap-first", config: true, order: "dap-first", role: "main", expectTool: true },
  { name: "disabled", config: false, order: "host-first", role: "main", expectTool: false },
  { name: "missing", config: "missing", order: "host-first", role: "main", expectTool: false },
  { name: "no-host", config: true, order: "no-host", role: "main", expectTool: false },
  { name: "restricted", config: true, order: "host-first", role: "restricted", expectTool: false },
  { name: "explicit-flag", config: false, order: "host-first", role: "main", flag: true, expectTool: true },
  { name: "old-host-config", config: true, order: "old-host", role: "main", expectTool: false },
  { name: "old-host-flag", config: false, order: "old-host", role: "main", flag: true, expectTool: true },
  { name: "no-protocol-host-flag", config: false, order: "no-protocol-host", role: "main", flag: true, expectTool: false },
  ...(process.env.PI_DAP_BASELINE_DIST === undefined
    ? []
    : [
        { name: "new-host-old-dap-flag", config: false, order: "host-first", role: "main", flag: true, expectTool: true, dist: process.env.PI_DAP_BASELINE_DIST },
        { name: "new-host-old-dap-config", config: true, order: "host-first", role: "main", expectTool: false, dist: process.env.PI_DAP_BASELINE_DIST },
      ]),
];

function run(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stdout.on("data", () => undefined);
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => resolve({ code, stderr }));
  });
}

function extensionOrder(order) {
  if (order === "host-first") return [provider, host, extension];
  if (order === "dap-first") return [provider, extension, host];
  if (order === "no-host") return [provider, extension];
  if (order === "old-host") return [provider, oldHost, extension];
  if (order === "no-protocol-host") return [provider, noProtocolHost, extension];
  throw new Error(`unknown order ${order}`);
}

const summary = { capturedAt: new Date().toISOString(), platform: process.platform, arch: process.arch, host, cases: [] };
let failed = 0;

for (const testCase of cases) {
  const runDir = await mkdtemp(join(tmpdir(), `pi-dap-${testCase.name}-`));
  const root = await realpath(runDir);
  const agent = join(root, "agent");
  const workspace = join(root, "workspace");
  await mkdir(agent, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(workspace, ".keep"), "");
  if (testCase.config !== "missing") {
    await writeFile(join(agent, "dap.json"), JSON.stringify({ enabled: testCase.config }));
  }
  const capture = join(evidence, `provider/${testCase.name}.jsonl`);
  await mkdir(dirname(capture), { recursive: true });
  const exts = extensionOrder(testCase.order).flatMap((path) => ["-e", path === extension && testCase.dist !== undefined ? testCase.dist : path]);
  const args = [
    "--no-extensions",
    ...exts,
    "--provider",
    "faux",
    "--model",
    "faux-1",
    "--approve",
    "--no-builtin-tools",
    ...(testCase.flag === true ? ["--dap"] : []),
    "-p",
    "run debug status",
  ];
  await rm(capture, { force: true });
  const result = await run(process.env.PI_CLI ?? "pi", args, {
    cwd: workspace,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agent,
      PI_DAP_CAPTURE: capture,
      PI_DAP_HOST_ROLE: testCase.role,
    },
  });
  await writeFile(join(evidence, `provider/${testCase.name}.log`), result.stderr);
  const rows = (await readFile(capture, "utf8").catch(() => ""))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const toolNames = rows[0]?.toolNames ?? [];
  const text = JSON.stringify(rows);
  const problems = [];
  if (result.code !== 0) problems.push(`pi exited ${result.code}`);
  if (rows[0]?.call !== 0) problems.push("capture was not a fresh run");
  if ((toolNames[0] === "debug") !== testCase.expectTool) problems.push(`first tools ${JSON.stringify(toolNames)}`);
  if (testCase.expectTool && !text.includes("status: ok, state: terminated")) problems.push("missing debug status result");
  if (problems.length > 0) failed += 1;
  summary.cases.push({ name: testCase.name, exit: result.code, toolNames, problems });
  console.log(JSON.stringify({ case: testCase.name, exit: result.code, toolNames, ok: problems.length === 0 }));
}

await writeFile(join(evidence, "runner.json"), `${JSON.stringify(summary, null, 2)}\n`);
if (failed > 0) {
  console.error(`${failed} case(s) failed`);
  process.exit(1);
}
