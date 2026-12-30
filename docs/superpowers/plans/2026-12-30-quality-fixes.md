# pi-dap 质量修复实施计划

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复已确认的 P1-01/P1-02/P1-03/P1-04/P2-01/P2-02 问题，并补齐可重复的回归测试。

**Architecture:** 保留现有协议、适配器、会话、服务、Pi 桥接分层；以最小改动收敛传输清理、子会话在途跟踪、取消信号透传、外部目标清理语义与监听器生命周期。

**Tech Stack:** TypeScript、Node.js streams/child_process/net、Vitest、现有 fake DAP fixtures。

## Global Constraints

- 使用中文注释与中文提交说明；不新增运行时依赖。
- 不改变工具 schema、权限策略、DAP 帧格式和 generation/handle 语义。
- 外部 attach 清理绝不发送 `terminate` 或 `terminateDebuggee: true`。
- 查询类取消不终止会话；launch/attach 取消必须完成有界清理。
- 每个任务先写失败测试，再写最小实现，再跑针对性验证。
- 不顺手重构与本次问题无关的模块。

## 文件结构规划

- `docs/superpowers/specs/2026-12-30-quality-fixes-design.md` — 本设计规范
- `docs/superpowers/plans/2026-12-30-quality-fixes.md` — 本实施计划
- `src/protocol/client.ts` — P2-01 幂等关闭与失败传输清理
- `src/protocol/framing.ts` — P2-02 FrameReader 监听器绑定与解绑
- `src/platform/socket.ts` — P1-03/P1-02 可取消连接
- `src/adapters/transport.ts` — P1-01 启动失败进程组回收、可选取消信号
- `src/core/session.ts` — P1-04/P1-02/P1-03 会话清理、子会话跟踪与请求取消
- `src/core/service.ts` — P1-03 服务入口信号透传、P1-01 连接失败结果处理
- `src/pi/bridge.ts` — P1-03 工具信号透传与移除取消后终止会话兜底
- `test/protocol/client.test.ts` — P2-01/P2-02 回归测试
- `test/integration/transport.test.ts` — P1-01 回归测试
- `test/integration/external-cleanup.test.ts` — P1-04 回归测试
- `test/integration/multi-target.test.ts` — P1-02 回归测试
- `test/unit/service-cancel.test.ts` — P1-03 服务层 launch/attach 取消回归测试
- `test/unit/bridge.test.ts` — P1-03 工具查询取消保留会话回归测试
- `test/fixtures/fake-dap-adapter.mjs` — 增加 slow-initialize/slow-query 模式与请求日志
- `test/fixtures/fake-hostile-adapter.mjs` — 忽略 SIGTERM 的 TCP 启动失败 fixture
- `test/fixtures/fake-multi-adapter.mjs` — 增加子会话数量/慢阶段/失败模式与请求日志

---

### Task 1: 协议层关闭与监听器清理（P2-01/P2-02）

**Goal:** `DapClient` 失败时幂等关闭底层传输，`FrameReader` 全路径解绑流监听器。

**Files:**
- Modify: `src/protocol/client.ts`, `src/protocol/framing.ts`
- Test: `test/protocol/client.test.ts`

**Boundaries:**
- Allowed to change: `src/protocol/client.ts`, `src/protocol/framing.ts`, `test/protocol/client.test.ts`
- Must not change: `src/core/**`, `src/pi/**`

**Interfaces:**
- Consumes: `DapTransport.close()`、`FrameWriter.end()`。
- Produces: `DapClient.fail()` 与 `DapClient.dispose()` 共享幂等关闭；`FrameReader.dispose()/emitClose()/fail()` 解绑 `data/end/close/error`。

**Acceptance:**
- 协议错误后 close 回调被调用一次，close 监听器收到原始 `E_PROTOCOL` 错误。
- `FrameReader` 在 dispose/自然关闭/错误后四个流监听器数量均为 0。
- 既有协议测试通过。

**Stop If:**
- 修改关闭语义会破坏会话 `disconnect` 先于 `dispose` 的顺序。

- [ ] **Step 1: 写失败测试**
  - `test/protocol/client.test.ts` 增加：自定义 transport 记录 `close` 次数；写入 malformed frame 断言 `close` 被调用且 `closeError` 为 `E_PROTOCOL`，随后 `dispose()` 不重复 close。
  - 增加 `FrameReader` 监听器计数测试：`listen()` 后四类各 1 个；`dispose()`、`stream.emit("end")`、`stream.emit("error", ...)` 后四类均为 0。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/protocol/client.test.ts`
  - Expect: close 未被调用、监听器计数大于 0。
- [ ] **Step 3: 写最小实现**
  - `src/protocol/client.ts` 提取幂等 `shutdown(error)`，`fail()` 调用它并保留原错误。
  - `src/protocol/framing.ts` 保存四个绑定监听器并在 `detach()` 中 `off`。
- [ ] **Step 4: 运行针对性验证**
  - Run: `npx vitest run test/protocol/client.test.ts`
  - Expect: 全部通过。
- [ ] **Step 5: 收口检查**
  - Run: `npm run typecheck && npm run lint`
  - Expect: 退出码 0。

### Task 2: 适配器启动失败清理（P1-01）

**Goal:** 任何启动/连接失败路径都等待并确认适配器进程组回收，清理失败时阻止重试并返回残留信息。

**Files:**
- Modify: `src/adapters/transport.ts`, `src/platform/socket.ts`
- Create: `test/fixtures/fake-hostile-adapter.mjs`
- Test: `test/integration/transport.test.ts`, `test/fixtures/fake-dap-adapter.mjs`

**Boundaries:**
- Allowed to change: `src/adapters/transport.ts`, `src/platform/socket.ts`, `test/fixtures/fake-hostile-adapter.mjs`, `test/fixtures/fake-dap-adapter.mjs`, `test/integration/transport.test.ts`
- Must not change: `src/core/session.ts`（由 Task 4 处理）, `src/pi/**`

**Interfaces:**
- Consumes: `terminateProcessGroup()`。
- Produces: `AdapterLaunchOptions.signal?: AbortSignal`；失败结果 `code: "E_CLEANUP_FAILED" | "E_CANCELLED"` 与 `residual?: string[]`。

**Acceptance:**
- 忽略 SIGTERM 的假适配器在 endpoint 超时/连接失败后被 SIGKILL 回收，两次尝试均无残留。
- 清理失败时不再继续第二次尝试并包含残留进程描述。
- 初始化超时后服务返回失败且适配器进程已退出、无 residue。
- 取消信号可在连接阶段中止 `connectLoopback()`。

**Stop If:**
- 当前测试环境不允许向自有进程组发送信号。

- [ ] **Step 1: 写失败测试**
  - 新建 `test/fixtures/fake-hostile-adapter.mjs`：记录 pid 到 `PI_FAKE_PID_FILE`，忽略 SIGTERM；`--mode=no-endpoint` 不输出 endpoint；`--mode=bad-endpoint --announce=<port>` 输出不可连接端口。
  - 新建 `test/integration/transport.test.ts`：node TCP descriptor + hostile fixture 测试 endpoint 超时与连接失败后所有 pid 不存活；用 `fake-dap-adapter.mjs --mode=slow-initialize` + `DebugService` 短 `startupTimeoutMs` 验证初始化超时无进程残留。
  - `test/fixtures/fake-dap-adapter.mjs` 增加 `slow-initialize` 模式（延迟 initialize 响应）。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/transport.test.ts`
  - Expect: 失败，发现残留 pid 或超时未按预期。
- [ ] **Step 3: 写最小实现**
  - `src/adapters/transport.ts` 增加进程组清理辅助函数并替换三处 `void signalGroup("SIGTERM")`；`establishStdio` 变异步；`establishTcp` 清理失败立即返回；接线 `signal`。
  - `src/platform/socket.ts` 的 `connectLoopback()` 支持可选 `AbortSignal`。
- [ ] **Step 4: 运行针对性验证**
  - Run: `npx vitest run test/integration/transport.test.ts`
  - Expect: 全部通过，pid 均已回收。
- [ ] **Step 5: 收口检查**
  - Run: `npm run typecheck && npm run lint`
  - Expect: 退出码 0。

### Task 3: 外部 attach 清理语义与适配器进程回收（P1-04）

**Goal:** 外部 attach 清理不发送 `terminate`/`terminateDebuggee: true`，同时回收自有适配器进程组。

**Files:**
- Modify: `src/core/session.ts`, `test/fixtures/fake-dap-adapter.mjs`, `test/fixtures/fake-multi-adapter.mjs`
- Test: `test/integration/external-cleanup.test.ts`

**Boundaries:**
- Allowed to change: `src/core/session.ts` 清理相关函数, `test/fixtures/fake-dap-adapter.mjs`, `test/fixtures/fake-multi-adapter.mjs`, `test/integration/external-cleanup.test.ts`
- Must not change: `src/core/service.ts` 的权限/身份校验逻辑

**Interfaces:**
- Consumes: `externalTarget`、`processHandle`、`terminateProcessGroup()`、fixtures 的 `PI_FAKE_REQUEST_LOG`。
- Produces: `runCleanup()` 统一 `terminateDebuggee: !externalTarget`、跳过外部目标 `terminate`、对自有适配器执行回收并报告失败。

**Acceptance:**
- fake adapter 日志中外部 attach 关闭路径没有 `terminate`，所有 `disconnect` 均为 `terminateDebuggee: false`。
- 忽略 disconnect 退出/忽略 SIGTERM 的适配器进程组在清理后被回收。
- 残余进程会报告 `cleanup_failed` 或 `adapter: "failed"`。
- 非外部 launch 既有清理测试保持通过。

**Stop If:**
- 无法在测试中可靠记录多连接请求日志。

- [ ] **Step 1: 写失败测试**
  - 给两个 fake fixture 增加 `PI_FAKE_REQUEST_LOG` 追加记录（request command + arguments）。
  - 新建 `test/integration/external-cleanup.test.ts`：
    - 直接构造 `DebugSession({ externalTarget: true, ... })` + `fake-dap-adapter --mode=stubborn`，attach 后 cleanup，断言日志无 terminate、disconnect 为 false、进程组已回收、`adapter: "released", target: "detached"`。
    - 用 `fake-multi-adapter`（externalTarget=true）等待子目标登记后 cleanup，断言全部 disconnect 为 false 且无 terminate、进程组已回收。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/external-cleanup.test.ts`
  - Expect: 日志出现 `terminate` 或 `terminateDebuggee: true`，或 stubborn 进程仍存活。
- [ ] **Step 3: 写最小实现**
  - `src/core/session.ts`：外部目标跳过 terminate；所有 disconnect 使用 `!this.externalTarget`；提取 `releaseProcessHandle()` 并在两个分支调用，失败记录 residual。
- [ ] **Step 4: 运行针对性验证**
  - Run: `npx vitest run test/integration/external-cleanup.test.ts test/integration/session.test.ts`
  - Expect: 全部通过。
- [ ] **Step 5: 收口检查**
  - Run: `npm run typecheck && npm run lint`
  - Expect: 退出码 0。

### Task 4: Node 子会话在途生命周期（P1-02）

**Goal:** 子会话数量限制包含在途任务，启动异常不产生未处理拒绝，父清理中止并等待在途子会话且无迟到登记。

**Files:**
- Modify: `src/core/session.ts`、`test/fixtures/fake-multi-adapter.mjs`
- Test: `test/integration/multi-target.test.ts`

**Boundaries:**
- Allowed to change: `src/core/session.ts` 子会话与清理相关函数, `test/fixtures/fake-multi-adapter.mjs`, `test/integration/multi-target.test.ts`
- Must not change: `src/core/service.ts`

**Interfaces:**
- Consumes: Task 1 的 `DapClient` 清理语义、Task 2 的 `connectLoopback(signal)`、Task 3 的清理分支。
- Produces: `pendingChildren` 跟踪、`startChild(configuration, mode, targetId, signal)`、`runCleanup()` 等待在途子会话。

**Acceptance:**
- 同时触发 6 个 `startDebugging` 只登记 4 个子目标，其余被拒绝且无未处理拒绝。
- 子会话 initialize 失败无 unhandledRejection，父会话仍可清理。
- 子 initialize/launch 阶段执行 cleanup 后无迟到子目标、`pendingChildren` 为空、监听器无残留。

**Stop If:**
- 现有 fixture 无法稳定模拟并发与慢阶段。

- [ ] **Step 1: 写失败测试**
  - 扩展 `fake-multi-adapter.mjs`：`--mode=many-children`（configurationDone 同时发 6 个 startDebugging）、`--mode=slow-child-init`、`--mode=slow-child-launch`、`--mode=child-init-fail`，在根/子事件中提供可等待标记。
  - `test/integration/multi-target.test.ts` 增加：并发超限、子 initialize 失败（捕获 unhandledRejection 为空）、terminate during initialize/launch 后等待一段时间断言无迟到登记、监听器数为 0、cleanup.residual 为空。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/integration/multi-target.test.ts`
  - Expect: 超过 4 个子目标被登记、出现未处理拒绝或清理后迟到子目标。
- [ ] **Step 3: 写最小实现**
  - `src/core/session.ts` 增加 `pendingChildren`、并发限制包含 pending、duplicate 检查、`AbortController`、`try/finally` 移除 initialized 监听、注册前状态复查、`runCleanup()` 中止并等待 pending、`dispose()` 中止 pending。
- [ ] **Step 4: 运行针对性验证**
  - Run: `npx vitest run test/integration/multi-target.test.ts`
  - Expect: 全部通过。
- [ ] **Step 5: 收口检查**
  - Run: `npm run typecheck && npm run lint`
  - Expect: 退出码 0。

### Task 5: AbortSignal 贯穿服务与会话（P1-03）

**Goal:** 外部取消信号贯穿 Pi bridge → DebugService → DebugSession → DapClient；启动取消完成清理，查询取消保留会话。

**Files:**
- Modify: `src/core/session.ts`, `src/core/service.ts`, `src/pi/bridge.ts`, `test/fixtures/fake-dap-adapter.mjs`（slow-query 模式）
- Test: `test/unit/service-cancel.test.ts`, `test/unit/bridge.test.ts`

**Boundaries:**
- Allowed to change: `src/core/session.ts` 请求/握手方法, `src/core/service.ts` 公共入口与 launch/attach/execute, `src/pi/bridge.ts` dispatch/approveAndRetry/execute, `test/fixtures/fake-dap-adapter.mjs`, `test/unit/service-cancel.test.ts`, `test/unit/bridge.test.ts`
- Must not change: `src/core/policy.ts`、工具 schema、权限确认文案

**Interfaces:**
- Consumes: `DapClient.RequestOptions.signal`、Task 2 `connectLoopback(signal)`、Task 4 child signal。
- Produces: `DebugService.launch(input, signal?)`、`attach(input, approval, signal?)`、`execute(input, signal?)`；`DebugSession` 各请求方法可选 `signal`；取消结果 `status: "cancelled", code: "E_CANCELLED"`。

**Acceptance:**
- 通过 Pi 工具取消 `evaluate` / `stack_trace` 返回 cancelled，随后 `status` 仍为原会话状态且可继续查询。
- 服务层取消 `launch` / `attach`（慢 initialize）返回 cancelled，会话未安装、适配器进程已回收、无 residue。
- 预取消信号在启动外部副作用前返回 cancelled。
- 外部 attach 取消清理不发送 terminate 或 terminateDebuggee: true。

**Stop If:**
- 取消语义与现有权限确认流程冲突。

- [ ] **Step 1: 写失败测试**
  - `test/fixtures/fake-dap-adapter.mjs` 增加 `slow-query` 模式（延迟 evaluate/stackTrace 响应约 500ms）。
  - 新建 `test/unit/service-cancel.test.ts`：用 `slow-initialize` 测试预取消/进行中取消 launch/attach，记录启动的 adapter pid 并断言已回收、无 residue；attach 使用 `PI_FAKE_REQUEST_LOG` 断言无 terminate 且 disconnect 为 false。
  - `test/unit/bridge.test.ts` 增加：启动后取消 evaluate 和 stack_trace，断言结果 cancelled、`status` 仍为 stopped、后续查询仍可用、最后 terminate 成功。
- [ ] **Step 2: 运行测试并确认失败**
  - Run: `npx vitest run test/unit/service-cancel.test.ts test/unit/bridge.test.ts`
  - Expect: 取消未生效、会话被错误终止或编译测试失败（服务入口尚未接受信号）。
- [ ] **Step 3: 写最小实现**
  - `src/core/session.ts`：握手/请求方法加可选 signal 并传给 `DapClient.request()`；取消 handshake 等待 cleanup 后返回 cancelled；查询 catch 取消返回 cancelled；`waitForOutput` 支持 signal。
  - `src/core/service.ts`：公共入口接 signal、副作用前检查、透传 connection/session，取消 launch/attach 调用 `finishSession()` 并返回一致状态；修正连接失败 `E_CANCELLED`/residual 处理。
  - `src/pi/bridge.ts`：dispatch/approveAndRetry 传 signal，移除 `void service.terminate()`，`cancelled` 视为错误结果。
- [ ] **Step 4: 运行针对性验证**
  - Run: `npx vitest run test/unit/service-cancel.test.ts test/unit/bridge.test.ts test/integration/session.test.ts test/integration/transport.test.ts`
  - Expect: 全部通过。
- [ ] **Step 5: 收口检查**
  - Run: `npm run typecheck && npm run lint`
  - Expect: 退出码 0。

### Task 6: 全量收口验证

**Goal:** 汇总所有修改，跑通当前平台可执行的标准质量门禁。

**Files:**
- Modify: 仅修复因全量检查发现的本任务相关回归。
- Test: 既有 `test/**` 与新增回归测试。

**Boundaries:**
- Allowed to change: 本计划涉及文件。
- Must not change: 无关模块或测试断言。

**Interfaces:**
- Consumes: Task 1–5 产物。
- Produces: 可交付的修复与新鲜验证证据。

**Acceptance:**
- `npm run typecheck` 通过。
- `npm run lint` 通过。
- `npm run test:unit`、`npm run test:protocol`、`npm run test:integration` 通过。
- `npm run build` 通过。
- 期间发现的失败仅在本任务范围内修复。

**Stop If:**
- 需要引入新依赖或改变公开契约才能通过。

- [ ] **Step 1: 运行协议/单元/集成测试**
  - Run: `npm run test:protocol && npm run test:unit && npm run test:integration`
  - Expect: 退出码 0，无新增失败。
- [ ] **Step 2: 运行静态检查与构建**
  - Run: `npm run typecheck && npm run lint && npm run build`
  - Expect: 退出码 0。
- [ ] **Step 3: 记录验证结果**
  - Record: 输出摘要、测试计数、失败数为 0。
