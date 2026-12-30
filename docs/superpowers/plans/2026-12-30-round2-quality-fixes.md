# pi-dap 第二轮质量问题修复 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复第二轮审阅确认的 6 项 P1 与 5 项 P2 问题，并补齐自动化回归测试。

**Architecture:** 保持现有 Bridge → DebugService → DebugSession → DapClient → Transport 分层；在现有生命周期、residue、AbortSignal 和协议请求机制内收敛缺陷，不引入新运行时依赖。

**Tech Stack:** TypeScript、Node.js、Vitest、现有 DAP fixtures。

## Global Constraints

- 优先最小实现，不增加新的状态机或权限框架。
- 不修改工具 schema、权限模型、generation/handle 语义和 DAP 帧格式。
- 所有代码注释使用中文；仅清理本次修改产生的无用代码。
- 本轮不处理 P2-06 仓库 CI。
- 所有验证命令必须在最后修改后执行并提供最新结果。

## 文件结构规划

- `src/pi/bridge.ts` — 授权确认前后复核 service/scope/root/host/trust 状态，防止迟到确认复用已释放 service。
- `src/core/service.ts` — disposed 状态、权限复核、内部启动 AbortController、residue 完整登记与重试、JDTLS 取消映射。
- `src/adapters/transport.ts` — 保持失败结果中的 process/residual 供 Service 登记 residue。
- `src/platform/abort.ts` — 提供合并外部与内部取消信号的辅助函数（带清理）。
- `src/protocol/client.ts` — 请求不等待阻塞写入；超时/取消立即结算，写入失败受控结算。
- `src/protocol/framing.ts` — FrameWriter 写入缓冲上限保护。
- `src/core/session.ts` — P1-04 子会话启动确认与 initialized 隔离、P1-06 单步映射、P2-02 状态事件序号与取消等待、P2-04 外部 disconnect 确认。
- `src/platform/jdtls.ts` — P2-01 接受并贯穿 AbortSignal，取消时回收进程组。
- `src/platform/process.ts` — P2-03 读取目标进程实际 UID。
- `test/fixtures/fake-dap-adapter.mjs` — 增加 disconnect-fail 等断言模式。
- `test/fixtures/fake-multi-adapter.mjs` — 增加 child-launch-fail 与 initialized 隔离断言模式。
- `test/unit/bridge.test.ts` — 迟到 attach 授权确认回归。
- `test/unit/service-cancel.test.ts` — terminate/launch 竞态与 service dispose 回归。
- `test/unit/service-residue.test.ts` — transport 与 handshake 残留登记/重试回归。
- `test/protocol/client.test.ts` — 写入阻塞超时/取消与无未处理拒绝回归。
- `test/integration/multi-target.test.ts` — 子会话 launch 失败回滚与 initialized 隔离回归。
- `test/integration/session.test.ts` — 单步命令映射、waitForStop 输出事件与取消回归。
- `test/integration/external-cleanup.test.ts` — 外部 attach disconnect 失败返回 unknown 回归。
- `test/integration/transport.test.ts` — 消除 100ms 固定超时抖动。
- `docs/superpowers/specs/2026-12-30-round2-quality-fixes-design.md` — 设计说明。

---

### Task 1: 权限撤回与迟到授权确认（P1-01）

**Goal:** 授权确认返回后，任何已失效的 service/scope/root/host/权限状态都不能再启动调试。

**Files:**
- Modify: `src/pi/bridge.ts`
- Modify: `src/core/service.ts`
- Test: `test/unit/bridge.test.ts`

**Acceptance:**
- 等待 attach 确认期间执行 `/dap off`，确认返回 true 后 attach 被拒绝，旧 service 无 active session。
- `disposed` service 拒绝新的 launch/attach。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/unit/bridge.test.ts`
  - Add: 交互 attach 等待 `ctx.ui.confirm`；等待确认期间执行 `/dap off`；随后 resolve(true)；断言 attach 失败、捕获的 service.session 为 undefined、service.isDisposed 为 true。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/unit/bridge.test.ts`
  - Expect: 新断言失败（当前迟到 attach 成功）。

- [ ] **Step 3: 写最小实现**
  - Change: `src/pi/bridge.ts` 增加统一授权有效性检查并在 `approveAndRetry` 前后调用。
  - Change: `src/core/service.ts` 增加 disposed 标记、`checkPermission` 实际调用并在异步副作用前复查授权。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/unit/bridge.test.ts test/unit/service-auth.test.ts`
  - Expect: 全部通过。

- [ ] **Step 5: 执行类型检查**
  - Run: `npm run typecheck`
  - Expect: 退出码 0。

### Task 2: residue 完整登记与清理重试（P1-02）

**Goal:** transport 残留与握手残留都进入统一 residue 状态，阻塞重启且可通过 `terminate` 重试。

**Files:**
- Modify: `src/core/service.ts`
- Test: `test/unit/service-residue.test.ts`

**Acceptance:**
- transport 清理失败后 `status` 为 cleanup_failed、launch 被 E_CLEANUP_FAILED 阻止、`terminate` 可重试并清除 residue。
- 握手清理失败后 `residueSession` 保存，`terminate` 重试可完成。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/unit/service-residue.test.ts`
  - Add: 模拟 `ManagedProcess.prototype.isGroupAlive()` 恒为 true，触发 transport 与 handshake 清理失败；断言 residue、阻断、重试与恢复。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/unit/service-residue.test.ts`
  - Expect: 新测试失败（当前 residue 未保存或不可重试）。

- [ ] **Step 3: 写最小实现**
  - Change: `src/core/service.ts`：`connectionFailure` 接收 adapter id 并登记 residue/process；`finishSession` 登记 residueSession；`terminate` 支持 residueProcess 重试清理。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/unit/service-residue.test.ts test/unit/service-retry.test.ts test/unit/service-auth.test.ts`
  - Expect: 全部通过。

### Task 3: 启动与终止生命周期屏障（P1-03）

**Goal:** `terminate` / `dispose` 中止并等待在途启动，返回状态与实际会话状态一致。

**Files:**
- Modify: `src/core/service.ts`
- Modify: `src/platform/abort.ts`
- Test: `test/unit/service-cancel.test.ts`

**Acceptance:**
- 慢 initialize 期间 `terminate()` 等待启动收敛，launch 返回 cancelled，service.session 为 undefined，无 residue。
- `dispose()` 同样会中止在途启动。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/unit/service-cancel.test.ts`
  - Add: 启动 slow-initialize 适配器，待 initialize 发出后调用 `service.terminate()`；断言 terminate 回报 ok、launch 为 cancelled、无 active session 与残留。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/unit/service-cancel.test.ts`
  - Expect: 新测试失败（当前 terminate 立即返回且 launch 之后仍可能安装 active）。

- [ ] **Step 3: 写最小实现**
  - Change: `src/platform/abort.ts` 提供链接 signal 与清理。
  - Change: `src/core/service.ts` 维护 `startController`、合并信号；`terminate`/`dispose` 中止并等待 `startTask`；启动内部在副作用及 install 前复查。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/unit/service-cancel.test.ts test/unit/service-auth.test.ts`
  - Expect: 全部通过。

### Task 4: 单步命令映射（P1-06）

**Goal:** 三种单步操作发送正确 DAP 命令。

**Files:**
- Modify: `src/core/session.ts`
- Test: `test/integration/session.test.ts`

**Acceptance:**
- `step_in` → `stepIn`、`step_over` → `next`、`step_out` → `stepOut` 均返回成功。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/integration/session.test.ts`
  - Add: 在 fake adapter 会话中依次执行三个单步操作并断言成功及状态 stopped。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/session.test.ts`
  - Expect: 当前 `step_in/step_over/step_out` 至少一个返回 E_CONTROL unsupported command。

- [ ] **Step 3: 写最小实现**
  - Change: `src/core/session.ts` 使用显式命令映射表。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/integration/session.test.ts`
  - Expect: 全部通过。

### Task 5: DAP 写入阻塞处理（P1-05）

**Goal:** 写入阻塞时请求仍受超时和取消控制，不产生未处理 rejection，也不无限挂起。

**Files:**
- Modify: `src/protocol/client.ts`
- Modify: `src/protocol/framing.ts`
- Test: `test/protocol/client.test.ts`

**Acceptance:**
- 自定义永不调用写入回调的 Writable 下，`request({ timeoutMs })` 按 E_TIMEOUT 拒绝；abort 按 E_CANCELLED 拒绝；没有 unhandledRejection。
- 写入缓冲超过限制时拒绝新写入。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/protocol/client.test.ts`
  - Add: blocked Writable fixture + timeout/abort 断言与 unhandledRejection 监听。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/protocol/client.test.ts`
  - Expect: 当前请求挂起并出现未处理 rejection。

- [ ] **Step 3: 写最小实现**
  - Change: `src/protocol/client.ts` 请求生命周期不等待写入完成；写入失败经 settle 结算；迟到结果安全忽略。
  - Change: `src/protocol/framing.ts` FrameWriter 增加 `maxQueuedBytes` 缓冲保护。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/protocol/client.test.ts`
  - Expect: 全部通过。

### Task 6: 子会话启动确认与 initialized 隔离（P1-04）

**Goal:** 子会话失败不登记/不提升，子会话之间不共享 initialized 唤醒。

**Files:**
- Modify: `src/core/session.ts`
- Modify: `test/fixtures/fake-multi-adapter.mjs`
- Test: `test/integration/multi-target.test.ts`

**Acceptance:**
- 子会话 launch 返回失败后 rootPromoted 为 false、children/pending 为空。
- 快子会话的 initialized 不唤醒慢子会话。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/integration/multi-target.test.ts`
  - Add: fixture `child-launch-fail` 与 `child-init-isolation` 模式及断言。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/multi-target.test.ts`
  - Expect: 当前失败子会话仍保留/提升，或共享 initialized 导致慢子会话提前完成。

- [ ] **Step 3: 写最小实现**
  - Change: `src/core/session.ts` 每个子客户端独立监听 initialized；await 并校验 launch/attach 响应；失败回滚 client/children/promoted 并 dispose。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/integration/multi-target.test.ts test/e2e/node.test.ts test/e2e/p1-node-worker.test.ts`
  - Expect: 通过。

### Task 7: 控制事件与取消等待（P2-02）

**Goal:** output 不导致控制操作提前返回；等待停止可取消且不破坏会话。

**Files:**
- Modify: `src/core/session.ts`
- Test: `test/integration/session.test.ts`

**Acceptance:**
- step/pause 等待期间输出事件不提前返回；取消等待返回 cancelled 且会话仍可查询。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/integration/session.test.ts`
  - Add: fixture 模式在 step/next 期间先发 output 再延迟发 stopped；断言 resume 等待 stopped 而非提前返回；abort 后取消。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/session.test.ts`
  - Expect: 当前 output 事件导致提前返回或 abort 不生效。

- [ ] **Step 3: 写最小实现**
  - Change: `src/core/session.ts` 增加 `stateEventSeq`；waitForStop 接收 signal；resume 使用状态事件序号并处理取消。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/integration/session.test.ts`
  - Expect: 通过。

### Task 8: 外部 attach 分离确认（P2-04）

**Goal:** disconnect 失败不能报告 detached，保留诊断并进入 cleanup_failed。

**Files:**
- Modify: `src/core/session.ts`
- Modify: `test/fixtures/fake-dap-adapter.mjs`
- Test: `test/integration/external-cleanup.test.ts`

**Acceptance:**
- fake adapter `disconnect-fail` 模式下 cleanup 返回 `target: "unknown"` 且 residual 非空。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/integration/external-cleanup.test.ts`
  - Add: 外部 attach + disconnect-fail；断言 target unknown、residual 非空、adapter 已回收。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/external-cleanup.test.ts`
  - Expect: 当前返回 detached。

- [ ] **Step 3: 写最小实现**
  - Change: `src/core/session.ts` 记录所有 disconnect 成功状态；外部 attach 任一失败时 target unknown、追加 residual、进入 cleanup_failed。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/integration/external-cleanup.test.ts test/e2e/python-attach.test.ts test/e2e/p1-node-attach.test.ts`
  - Expect: 通过。

### Task 9: JDT LS 取消链路（P2-01）

**Goal:** JDT LS 启动和就绪等待响应取消并清理进程组。

**Files:**
- Modify: `src/platform/jdtls.ts`
- Modify: `src/core/service.ts`
- Test: `test/unit/service-java-port.test.ts`（或新增针对性测试）

**Acceptance:**
- 取消 signal 后 JDT LS 等待及时结束，service 返回 cancelled，无进程残留。

- [ ] **Step 1: 写失败测试**
  - Test file: `test/unit/service-java-cancel.test.ts`
  - Add: 注入永不返回的 `startJdtls`? 或直接测试 `startJdtls` 取消；优先用可控假 LSP/进程注入。若现有注入点不支持，至少测试 service 将信号传入 `startJdtls` 并映射 E_CANCELLED。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: 新测试文件
  - Expect: 当前 startJdtls 不接收 signal 或取消不生效。

- [ ] **Step 3: 写最小实现**
  - Change: `src/platform/jdtls.ts` 增加 signal，abort 竞速与清理；`src/core/service.ts` 传递 signal、处理 E_CANCELLED/E_CLEANUP_FAILED。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: 相关 unit 测试
  - Expect: 通过。

### Task 10: 目标进程 UID（P2-03）与测试确定性（P2-05）

**Goal:** 目标身份 UID 读取真实目标；transport 超时测试不再依赖 100ms。

**Files:**
- Modify: `src/platform/process.ts`
- Modify: `test/integration/transport.test.ts`
- Test: 相关 unit/integration

**Acceptance:**
- `readProcessIdentity(process.pid).uid` 与真实 UID 一致；transport 启动失败用例使用更合理预算并稳定通过。

- [ ] **Step 1: 写失败/回归测试**
  - Test file: `test/unit/process-identity.test.ts` 或现有 service-auth 测试
  - Add: 读取当前进程身份并断言 UID 与 `ps` 目标 UID 一致（不使用 `process.getuid()` 作为实现依据）。
  - Modify: `test/integration/transport.test.ts` 将 100ms 改为确定性预算（如 1500ms）或 fixture 就绪同步。

- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/transport.test.ts`
  - Expect: 当前实现下回归断言/稳定性问题可复现（若当前环境 UID 相同，使用 mock 或直接阅读对比并在实现后回归）。

- [ ] **Step 3: 写最小实现**
  - Change: `src/platform/process.ts` 使用 `ps -o uid=` 读取目标 UID。
  - Change: 更新测试预算。

- [ ] **Step 4: 运行针对性验证并确认通过**
  - Run: `npx vitest run test/integration/transport.test.ts test/unit/service-auth.test.ts`
  - Expect: 通过。

### Task 11: 全量验证与收口

**Goal:** 所有基础测试、构建与可用真实 E2E 通过。

- [ ] **Step 1: 运行类型检查与 lint**
  - Run: `npm run typecheck && npm run lint`
  - Expect: 退出码 0（仅保留既有 warning）。

- [ ] **Step 2: 运行协议、单元、集成测试**
  - Run: `npm run test:protocol && npm run test:unit && npm run test:integration`
  - Expect: 全部通过。

- [ ] **Step 3: 运行构建**
  - Run: `npm run build`
  - Expect: 退出码 0。

- [ ] **Step 4: 运行可用真实适配器 E2E**
  - Run: `npx vitest run test/e2e/node.test.ts test/e2e/python-attach.test.ts test/e2e/p1-node-attach.test.ts test/e2e/p1-node-worker.test.ts`
  - Expect: 全部通过（不可用环境项单独说明）。

- [ ] **Step 5: 准备提交**
  - 检查 `git diff` 仅包含本轮修改与 spec/plan；不提交既有未跟踪文件。
