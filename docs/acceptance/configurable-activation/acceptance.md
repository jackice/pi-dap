# 可配置启用联合验收

日期：2026-12-02 ｜ 状态：**候选验收，待独立 reviewer 收口**

规格快照：`dotfiles/docs/pi-lsp-dap-configurable-activation-implementation-plan-v1.0.md`（内容 v1.2），SHA-256 `3c8977647eabd2c1c272101d67a204115f056945fe912dcffdd1749fd7fa27f7`。该文件被 dotfiles 本地 `.git/info/exclude` 忽略（`/docs`），因此以本哈希固定。

## 交付 commit

| 仓库 | 分支 | commits |
|---|---|---|
| pi-lsp | `main` | `b3e4488`（实现）、`62b6bf9`（验收证据） |
| pi-dap | `develop` | `854c080`（实现）、`baf4912`（验收证据） |
| dotfiles | `feat/refactor-pi` | `ba3d051`（宿主 serial） |

## 证据索引

| 类型 | 位置 |
|---|---|
| 基线 | 两仓 `docs/acceptance/configurable-activation/baseline.md` |
| 契约矩阵 | 两仓 `docs/acceptance/configurable-activation/contract-matrix.md` |
| 首轮配置矩阵 | 两仓 `provider/`、`runner.json` |
| TUI/RPC | `lifecycle/tui-*.txt`、`rpc.json` |
| 真实工具链 | `docs/acceptance/G2/real-servers.json`、`lifecycle/dap-e2e.json` |
| serializer | `provider/serializer-*.jsonl` |
| 性能 | `perf.json` |
| 回滚 | `rollback.md` |
| 评审 | `review-spec.md`、`review-quality.md` |

## Definition of Done 对照

| 条目 | 状态 |
|---|---|
| G0 源码/宿主/基线确认 | PASS |
| 两个 enabled 配置实现且保留旧行为 | PASS |
| 仅配置一次即可首轮使用工具 | PASS（双顺序各 10/10；LSP runner/TUI） |
| C01–C16、L01–L15、D01–D25 | PASS；仅 D24 子代理为 NOT_RUN，L12 跨 runner 登记为计划内遗留，见矩阵 |
| DAP host 缺失/拒绝/restricted/过期 scope/未授权 attach/evaluate fail closed | PASS |
| 手动 off 与撤销不被配置覆盖 | PASS |
| 真实 Pi CLI/TUI、RPC/SDK、serializer、双顺序 | PASS（reload 专项除外） |
| 五类真实语言工具链 | PASS（LSP 5 语言；DAP 16 e2e，2 skip 为 macOS attach 环境限制） |
| 性能/Token 门禁 | PASS（启动、RSS、0 子进程、schema 字节已披露） |
| typecheck/lint/test/build/pack/真实安装/回滚 | PASS |
| 独立 spec/quality reviewer 关闭阻断与 high | **第一轮已完成并修复；第二轮回执中** |
| 无新增运行时依赖、无不相关重构 | PASS |

## 未关闭项

- D24 子代理 restricted 真实 SDK 会话。
- 跨 runner 清理登记、1 MiB 配置读取硬化（计划内明确遗留，未在本次宣称完成）。
- macOS Go/Rust PID attach：环境不支持，相关代码未改动。

## 第二轮复核

- SpecRecheck：第一轮 7 条全部 FIXED；发现 starting 窗口孤儿回归，已用 `whenIdle()` 修复。
- QualityRecheck：无 Blocker/High；B1、H1–H3、M1/M2/M3/M5/L1 FIXED；并发 cleanup 与 idle timer 已补。
- FinalRecheck（HEAD `c3e5a90`）：**PASS**，无 Blocker/High/Medium。
- 最终状态：无已知 Blocker/High；L2 专项竞态测试与 D24 仍为 PARTIAL/NOT_RUN。

## 结论

在上述证据范围内，功能与安全契约通过；独立评审无未关闭 Blocker/High。D24、跨 runner 清理登记、1 MiB 硬化与 macOS attach 环境限制未宣称完成。

