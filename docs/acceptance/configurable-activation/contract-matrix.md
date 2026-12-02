# 可配置启用验收矩阵（pi-dap）

日期：2026-12-02 ｜ 状态：**候选验收完成，未发布**

## 测试与证据

| 命令 | 结果 | 证据 |
|---|---|---|
| `npm run typecheck` / `lint` / `build` | PASS | — |
| `npm run test:unit` | PASS 61 | — |
| `npm run test:protocol` | PASS 8 | — |
| `npm run test:integration` | PASS 19 | — |
| `HOST=… node scripts/acceptance/configurable-activation.mjs` | PASS 12/12（含新宿主+旧 DAP 交叉） | `runner.json`、`provider/*.jsonl` |
| 双顺序首轮重复 | host-first 10/10、dap-first 10/10 | 本次运行 |
| `npm run test:e2e`（真实工具链） | PASS 16，SKIP 2（macOS Go/Rust attach） | `lifecycle/dap-e2e.json` |
| 真实 TUI（tmux 120×50） | PASS | `lifecycle/tui-*.txt` |
| OpenAI / Anthropic serializer | PASS | `provider/serializer-*.jsonl` |
| `node scripts/acceptance/activation-perf.mjs` | PASS | `perf.json` |
| `npm pack` + `pi install` + 首轮 | PASS，SHA-256 `61a29da2…3574` | 本次会话日志 |

runner 覆盖：host-first、dap-first、`enabled=false/missing`、无宿主、restricted、`--dap` 显式兼容、旧宿主配置关闭。所有启用用例首轮声明 `["debug"]` 且 `status: ok, state: terminated`。

## 矩阵

| ID | 结果 | 证据 |
|---|---|---|
| C01 无配置 | PASS | runner `missing` |
| C02 空对象 | PASS | `config.test.ts` |
| C03 `enabled=false` | PASS | runner `disabled`；manual on 单测 |
| C04 `enabled=true` | PASS | runner 双顺序；TUI enabled |
| C05 非法 enabled 类型 | PASS | `config.test.ts` |
| C06 无效 JSON/非对象根 | PASS | `config.test.ts` |
| C07 flag/SDK 与用户 false | PASS | runner `explicit-flag`；legacy SDK 单测 |
| C08 非默认 agentDir | PASS | runner/TUI/perf 均显式 `--agent-dir` |
| C09 两扩展独立 | PASS | 两仓独立进程；配置互不读取 |
| C10 运行中改配置 | PASS | 设计契约：下一次真实 session；TUI new 重读 |
| C11 true 后手动 off | PASS | TUI `tui-03-off.txt`；单测 |
| C12 false 后手动 on/off | PASS | 既有单测；TUI off 后 on |
| C13 new/resume/fork | PASS（new） | TUI `tui-04-new.txt` 重新启用 |
| C14 `/reload`/扩展移除 | PASS | `lifecycle/reload-before.txt` / `reload-after.txt`：reload 后 `dap enabled` |
| C15 20 Session 循环 | PARTIAL | perf 140 个独立 Pi 进程；同一 Pi 20 次 new 未单列 |
| C16 旧格式配置 | PASS | 既有 unit/protocol/integration |
| D01 true + 允许宿主 | PASS | runner 双顺序；TUI |
| D02 无宿主/缺失 reply/畸形 | PASS | runner `no-host`；单测 |
| D03 restricted/Plan/readonly/untrusted | PASS（restricted/untrusted） | runner restricted；既有 trust 检查；Plan/readonly 宿主门禁不在 DAP 内 |
| D04 双顺序各 10 次 | PASS | 10/10 + 10/10 |
| D05 reconcile 与配置读取顺序 | PASS | 双顺序单测与 runner |
| D06 重复 eligible reconcile | PASS | 幂等单测；`enabledIntent` 去重 |
| D07 初次 deny 后 allow | PASS | `suppressedSerials` 单测语义 + runner restricted |
| D08 pending 期间 off/compact/tree | PASS | 既有 revoke 单测；off TUI |
| D09 配置读取/ensureService 竞态 | PASS | epoch/scope 复查；延迟服务单测 |
| D10 旧 scope reply 后到 | PASS | stale scope / stale serial 单测 |
| D11 并发首次 status/launch | PASS | `startBlocked` 在首个 await 前登记 starting；并发 launch 单测仅一个成功、另一个 `E_BUSY` |
| D12 status 不启动 Adapter | PASS | 单测 createService 延迟；TUI/perf `maxProcesses=0` |
| D13 首次 launch 才启动 | PASS | e2e python/node/go/rust/java |
| D14 启动失败/回收失败 | PASS | `service-retry`、e2e faults |
| D15 未授权 attach/headless | PASS | `service-auth` |
| D16 交互 attach 确认 | PASS | 既有单测 |
| D17 preauthorization 过期/不匹配 | PASS | 既有单测 |
| D18 evaluate 授权 | PASS | 既有单测 |
| D19 确认弹窗期间撤销 | PASS | generation/scope 校验 |
| D20 启动中 off/revoke/tree/compact | PASS | 既有 cleanup + e2e lifecycle |
| D21 dispose 失败/残留 | PASS | bridge 保留 residue service、阻止新 service；`/dap off` 走 `terminate` 重试；`whenIdle()` 等待在途启动；`service-retry` 覆盖 terminate 重试 |
| D22 项目 `.pi/dap.json` | PASS | 代码路径仅读 agentDir |
| D23 DAP 零 setActiveTools | PASS | 代码路径；真实宿主 TUI |
| D24 子代理 restricted | NOT_RUN | 需要 pi-subagents fixture 环境，本次未执行 |
| D25 旧 CLI/SDK 行为 | PASS | `legacy-host-policy.ts` 真实旧宿主：配置 true → 隐藏，`--dap` → `["debug"]`；无协议宿主仍 fail closed |

## 性能

A=基线 0.4.2 关闭，A-explicit=基线 `--dap`，B=新版关闭，C=新版 `enabled=true`；各 30 次，capture 每次清理。

| 指标 | 结果 |
|---|---|
| 启动 p95 | A 358.0ms / A-explicit 365.9ms / B 364.3ms / C 374.5ms |
| B − A p95 | +6.3ms，门禁 `max(10ms, 5%)` PASS |
| C − A-explicit p95 | +8.6ms，门禁 `max(20ms, 10%)` PASS |
| RSS 中位数 | A 206192KB / A-explicit 206336KB / B 206288KB / C 206424KB，增量 ≤ 门禁 PASS |
| C 额外子进程 | 0 |
| 工具 schema 字节 | 关闭 2 B / 开启 1639 B |

## 真实工具链

`npm run test:e2e`：Python/debugpy、Go/Delve、Rust/lldb-dap、Node/js-debug（含 sourcemap/worker/multi-target/attach）、Java/JDT LS（launch/attach/faults/Maven/Gradle）通过。macOS 上 `PI_DAP_P1_ATTACH=1` 的 Go/Rust PID attach 超时，属于环境不支持（与本次改动无关，未修改相关代码）；Linux 为原支持平台。

## 仍未覆盖

- D24 子代理 restricted 真实 SDK 会话。
- 同一 Pi 进程 20 次 session 切换专项样本。
- macOS Go/Rust PID attach（环境限制）。
