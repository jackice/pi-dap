# pi-dap 第三轮质量问题修复 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复第三轮审阅确认的 6 项 P1 与 5 项 P2 可靠性与协议边界问题，并补充自动化回归。

**Architecture:** 保持 Bridge → DebugService → DebugSession → DapClient → Transport 分层；通过代际绑定、共享清理任务、目标级控制状态、LSP 帧校验和 JDT LS 清理结果传递收敛生命周期。

**Tech Stack:** TypeScript 5.9、Node.js streams、Vitest 3、DAP/LSP JSON-RPC、现有 fake DAP fixtures。

## Global Constraints

- 不新增运行时依赖，不重构模块边界，不改变 DAP 帧格式。
- 所有代码注释使用中文；不添加复述行为的注释。
- 保留既有权限模型、generation/handle 语义与默认行为。
- 所有修复先写失败测试再实现。
- P2-06 CI 不纳入本轮。

## 文件结构规划

- `src/pi/bridge.ts` — evaluate/attach 授权绑定请求时代际；disposed Service 清理后重建。
- `src/core/service.ts` — 统一 cleanupTask 屏障、residue 分类与外部 detach 人工核验恢复、JDT LS 清理结果合并。
- `src/core/session.ts` — 目标级控制状态、线程退出清理、子会话配置失败回滚、外部 detach 诊断保留、evaluate 取消提示、lint 正则说明。
- `src/core/actions.ts` — `DebugToolInput` 增加 `acknowledge_detach?: boolean`。
- `src/protocol/lsp.ts` — JSON-RPC 帧校验、fail 清理、监听器释放与缓冲上限。
- `src/platform/jdtls.ts` — `dispose()` 返回清理结果。
- `test/unit/bridge.test.ts` — 迟到 evaluate 授权跨代际、disposed Service 重建回归。
- `test/unit/service-retry.test.ts` — 并发 terminate/dispose 共享清理屏障回归。
- `test/unit/service-residue.test.ts` — 外部 detach 未确认恢复与 JDT LS 清理失败回归。
- `test/unit/service-java-port.test.ts` — JDT LS dispose 失败登记 residue 与重试回归。
- `test/integration/session.test.ts` — continued/延迟 stopped、step 超时状态同步、evaluate 取消提示、线程退出。
- `test/integration/external-cleanup.test.ts` — 外部 disconnect 失败重试不产生 client disposed 噪声。
- `test/integration/multi-target.test.ts` — 子会话 configurationDone 失败回滚。
- `test/protocol/lsp.test.ts` — 畸形 LSP 帧、监听器释放与缓冲上限。
- `test/fixtures/fake-dap-adapter.mjs` — 控制事件时序与线程退出模式。
- `test/fixtures/fake-multi-adapter.mjs` — 子会话配置失败模式；移除未使用变量。
- `src/pi/renderer.ts` — 控制字符正则局部规则说明。
- `docs/troubleshooting.md` — 记录外部 detach 人工核验与 `acknowledge_detach` 恢复方式。

---

### Task 1: 授权代际绑定与 Bridge disposed Service 重建

**Goal:** 迟到 evaluate 确认不能授予新会话；清理成功后不再复用 disposed Service。

**Files:**
- Modify: `src/pi/bridge.ts`, `src/core/actions.ts`
- Test: `test/unit/bridge.test.ts`

**Boundaries:**
- Allowed: `src/pi/bridge.ts`, `src/core/actions.ts`, `test/unit/bridge.test.ts`
- Must not change: 其他 core/service 文件

**Interfaces:**
- Consumes: `service.generation`, `service.session?.sessionId`, `service.isDisposed`
- Produces: authorizeEvaluate/authorizeAttach 使用请求前捕获代际

- [ ] **Step 1:** 在 `test/unit/bridge.test.ts` 增加“evaluate 确认挂起期间终止 A 并启动 B，旧确认被拒绝且 B 仍需授权”测试。
- [ ] **Step 2:** 运行 `npx vitest run test/unit/bridge.test.ts -t "evaluate confirmation"`，确认因旧代际授权成功而失败。
- [ ] **Step 3:** `approveAndRetry` 捕获 generation/sessionId/attach generation，确认后校验并写入捕获代际。
- [ ] **Step 4:** 增加“/dap off 清理失败后重试成功，下一次 launch 重建新 Service”测试；在 `createServiceFor` 处理 `isDisposed && residueDiagnostic() === undefined`。
- [ ] **Step 5:** 运行 `npx vitest run test/unit/bridge.test.ts` 全量通过。

### Task 2: 统一 Service 清理屏障

**Goal:** terminate、dispose、自动清理共享一个任务与结果，并发调用等待同一完成。

**Files:**
- Modify: `src/core/service.ts`
- Test: `test/unit/service-retry.test.ts`

**Boundaries:**
- Allowed: `src/core/service.ts`, `test/unit/service-retry.test.ts`
- Must not change: session 协议层

**Interfaces:**
- Produces: `cleanupTask`、`startActiveCleanup(active, reason)`、`retryResidueCleanup(acknowledgeDetach)`

- [ ] **Step 1:** 增加可阻塞 cleanup 测试：第一次 terminate 进入清理后并发第二次 terminate 与 dispose，断言均未提前完成。
- [ ] **Step 2:** 运行 `npx vitest run test/unit/service-retry.test.ts`，确认当前实现第二次 terminate 提前返回 ok。
- [ ] **Step 3:** 重构 Service 清理：共享 cleanupTask，清理任务覆盖 session 清理、JDTLS dispose、residue 登记与结果；自动 cleanup 事件走同一任务。
- [ ] **Step 4:** 断言成功与失败两种结果都被并发等待者观察到；运行 `npx vitest run test/unit/service-retry.test.ts` 通过。

### Task 3: 外部 detach 恢复与 JDT LS 清理结果

**Goal:** 外部 detach 未确认不再反复发送到 disposed client，可经人工核验显式清门禁；JDT LS 清理失败进入 residue 并可重试。

**Files:**
- Modify: `src/core/session.ts`, `src/core/service.ts`, `src/platform/jdtls.ts`, `src/core/actions.ts`
- Test: `test/integration/external-cleanup.test.ts`, `test/unit/service-residue.test.ts`, `test/unit/service-java-port.test.ts`

**Boundaries:**
- Allowed: 上述 core/platform 文件及测试
- Must not change: external 目标永不被 signal 的约束

**Interfaces:**
- `DebugSession.retryCleanup` 保留原始 detach 失败且跳过已关闭客户端；
- `DebugService.terminate(acknowledgeDetach?)`；
- `JdtlsSession.dispose(): Promise<{ clean: boolean; residual: string[] }>`。

- [ ] **Step 1:** 增加 session 测试：disconnect 失败后 `retryCleanup` 结果不含 `client disposed` 且保留原始 disconnect 失败。
- [ ] **Step 2:** 增加 service 测试：外部 detach 未确认时无 ack 返回 `E_CLEANUP_FAILED` 并提示人工核验；带 `acknowledge_detach` 返回 ok/target unknown 且清空 residue。
- [ ] **Step 3:** 增加 JDT LS dispose 返回 `clean: false` 的测试：服务登记 residue、阻止 launch、`terminate` 重试成功后可恢复。
- [ ] **Step 4:** 实现 session detach 失败记忆与跳过已关闭客户端；实现 service 分类恢复与 JDT LS 清理检查 helper。
- [ ] **Step 5:** 运行 `npx vitest run test/integration/external-cleanup.test.ts test/unit/service-residue.test.ts test/unit/service-java-port.test.ts` 通过。

### Task 4: 控制状态一致性、线程退出与子会话配置失败

**Goal:** step/pause 等待目标 stopped 且超时状态一致；线程退出清理路由；子会话配置失败回滚。

**Files:**
- Modify: `src/core/session.ts`, `test/fixtures/fake-dap-adapter.mjs`, `test/fixtures/fake-multi-adapter.mjs`
- Test: `test/integration/session.test.ts`, `test/integration/multi-target.test.ts`

**Boundaries:**
- Allowed: 上述 session/fixture/test 文件
- Must not change: DAP 命令映射

**Interfaces:**
- 目标级 stopped 序号/状态辅助；
- `startChild` 配置请求不再吞错。

- [ ] **Step 1:** fixture 增加 `continued-then-stopped`、`step-no-stop`、`thread-exit` 与子会话 `child-config-fail` 模式。
- [ ] **Step 2:** 增加测试：continued 后延迟 stopped 必须等待；step 超时返回 running 且 session/thread 一致；线程 exited 后不再可查询；子会话 configurationDone 失败回滚。
- [ ] **Step 3:** 运行对应测试确认当前实现失败。
- [ ] **Step 4:** 实现目标级控制序号与等待、状态同步、线程删除、子配置错误传播。
- [ ] **Step 5:** 运行 `npx vitest run test/integration/session.test.ts test/integration/multi-target.test.ts` 通过。

### Task 5: LSP 协议防护与 lint 清理

**Goal:** 畸形 LSP 帧不逃逸，fail/dispose 释放监听器；lint 无警告；补充取消说明。

**Files:**
- Modify: `src/protocol/lsp.ts`, `src/core/session.ts`, `src/pi/renderer.ts`, `test/fixtures/fake-multi-adapter.mjs`, `docs/troubleshooting.md`
- Test: `test/protocol/lsp.test.ts`, `test/protocol/client.test.ts`, `test/unit/bridge.test.ts`

**Boundaries:**
- Allowed: 上述 protocol/renderer/fixture/docs 文件
- Must not change: DAP 帧格式与公开工具动作

- [ ] **Step 1:** 新建 `test/protocol/lsp.test.ts`：畸形 JSON/字段类型不抛异常、pending 被拒绝、dispose/error 后监听器为 0、合法 request/notification 正常。
- [ ] **Step 2:** 增加 evaluate 本地取消 warning 断言与 troubleshooting 说明。
- [ ] **Step 3:** 运行 `npx vitest run test/protocol/lsp.test.ts` 确认现实现异常或失败。
- [ ] **Step 4:** 实现 LspClient 校验、缓冲上限、监听器绑定清理；增加 evaluate cancelled warning；移除未使用变量并对控制字符正则添加局部说明。
- [ ] **Step 5:** 运行 `npm run lint && npm run typecheck` 无警告通过。

### Task 6: 全量验证与提交

**Goal:** 所有基础测试、构建与可用真实适配器 E2E 通过后提交推送。

**Files:**
- Verify: 全仓库
- Commit: 仅本轮相关文件，保留既有未跟踪文件

**Boundaries:**
- Allowed: 运行检查与提交
- Must not change: 既有未跟踪文件

- [ ] **Step 1:** 运行 `npm run typecheck && npm run lint && npm run build`。
- [ ] **Step 2:** 运行 `npm run test:protocol && npm run test:unit && npm run test:integration`。
- [ ] **Step 3:** 运行当前平台可用的真实适配器 E2E（Node/Python/Go/Rust/Java 中环境满足者）。
- [ ] **Step 4:** 检查 `git diff --check`、无残留测试进程与工作区边界。
- [ ] **Step 5:** 提交并推送 `develop`。
