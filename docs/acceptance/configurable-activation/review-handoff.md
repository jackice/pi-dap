# Review Handoff：LSP/DAP 可配置启用

## 目标

验证 `enabled` 配置增量是否满足计划 §3–§5 的行为与安全契约，并且没有引入竞态、权限扩大、首轮声明缺失或进程/监听泄漏。

## 范围

| 仓库 | 分支 | commits |
|---|---|---|
| `/Users/jackice/dev/src/github.com/jackice/pi-lsp` | `main` | `b3e4488`、`62b6bf9` |
| `/Users/jackice/dev/src/github.com/jackice/pi-dap` | `develop` | `854c080`、`baf4912` |
| `/Users/jackice/dev/src/github.com/jackice/dotfiles` | `feat/refactor-pi` | `ba3d051` |

关键文件：

- `pi-lsp/src/config.ts`、`pi-lsp/src/pi/bridge.ts`、`pi-lsp/test/unit/{config,bridge}.test.ts`
- `pi-dap/src/config.ts`、`pi-dap/src/pi/bridge.ts`、`pi-dap/test/unit/{config,bridge}.test.ts`
- `dotfiles/pi/.pi/agent/extensions/dap-host-policy.ts`
- 两仓 `docs/acceptance/configurable-activation/`

Out of scope：原 LSP/DAP 协议实现、适配器解析、真实工具链内部行为；发布与版本号。

## 计划依据

`/Users/jackice/dev/src/github.com/jackice/dotfiles/docs/pi-lsp-dap-configurable-activation-implementation-plan-v1.0.md`（v1.2 内容）。

## 实现摘要

- LSP：用户级 `enabled` 字面布尔；`session_start` 读取一次用户配置，仅当显式或用户 true 时读取项目配置；项目 `enabled:false` 仍否决；保留 flag/SDK/手动命令与 lazy 启动；epoch 防止迟到发布。
- DAP：用户级 `enabled`；`session_start` 读取配置意图；reconcile v1 增加可选 `sessionSerial`；host-first 消息暂存为候选，DAP `session_start` 后用同步 `check` 绑定并 `changed`；旧宿主无 serial 保持旧握手且不获得配置来源意图；服务构造延迟到首次真实工具调用并 single-flight。
- 宿主：每次 `session_start` 递增 serial；reply 绑定发送时 scope/serial；tree/compact 保持 serial 旋转 scope。
- 未实现（计划内遗留）：跨 runner 清理登记、1 MiB 配置读取硬化、DAP transport 全分支回收屏障。

## 验证证据

| 检查 | 结果 |
|---|---|
| 两仓 typecheck/lint/build | PASS |
| LSP unit 124 / protocol 24 / integration 16 | PASS |
| DAP unit 61 / protocol 8 / integration 19 | PASS |
| LSP runner 6/6、RPC、TUI off/on/new | PASS |
| DAP runner 9/9、双顺序各 10/10、TUI | PASS |
| DAP e2e 16 passed / 2 skipped | PASS（macOS Go/Rust attach 环境限制） |
| 真实 5 语言服务器 | PASS |
| OpenAI/Anthropic serializer | PASS |
| LSP/DAP perf A/B/C 30 次 | PASS（启动、RSS、0 子进程） |
| tarball install + 首轮 | PASS |
| 回滚演练 | PASS |

证据索引：`pi-lsp/docs/acceptance/configurable-activation/`、`pi-dap/docs/acceptance/configurable-activation/`。

## 重点审查问题

1. `sessionSerial` 在 host-first/dap-first/reload/tree/compact/旧宿主下的状态机是否收敛，是否存在错误回退。
2. `bindCandidate`/`onReconcile` 是否可能在撤销后复活配置意图；reply 是否可能被异步或旧调用消费。
3. `ensureService` single-flight 与 scope/epoch 复查是否足以阻止迟到 service 挂载。
4. LSP `epoch` 检查位置是否能阻止 off/shutdown 后迟到 `setActiveTools`。
5. 配置诊断、未知键、非布尔值是否安全且不泄漏内容。
6. 性能脚本的测量点与阈值解释是否可信（RSS 采样保持、进程数）。

## 已知风险

- macOS 上 Go/Rust PID attach 超时：环境限制，未改相关代码。
- 同一 Pi 内 20 次 new 的专项样本未单独采集。
- D24 子代理 restricted 真实会话未执行。

## 第一轮评审修复（待重审）

- DAP `/dap off`、tree/compact、shutdown 同步清 `pendingIntent`/`pendingIntentExplicit`；legacy host 不再复活显式 off。
- DAP 抑制分支仍更新 `policy` 当前 scope，tree/compact 后可显式 `/dap on`。
- LSP `epoch` 在 `disable()` 入口同步递增；`session_start` 读配置前捕获 token，`enable` 发布前校验；新增 deferred `loadConfig` + off 单测。
- DAP `DebugService` 在首个 await 前登记 `starting`，并发 launch 第二个返回 `E_BUSY`；新增并发单测。
- bridge 增加 cleanup barrier：teardown 保留 service 直到清理完成，residue 阻止新 service；`/dap off` 对 residue 走 `terminate` 重试。
- 新宿主接受旧 DAP 缺省 serial 的 reply，仅拒绝出现但不匹配的 serial。
- 验收 runner/perf 每次删除 capture 并断言 `call===0`/30 样本；新增真实旧宿主 fixture 与新宿主+旧 DAP 交叉用例。
- 二次复核发现的 starting 窗口：`DebugService.dispose()` 先 `whenIdle()` 等待在途 launch/attach 完成再清理，避免迟到 install 成为孤儿；scope 恢复测试改用单可变 scope 宿主以具备判别力。
