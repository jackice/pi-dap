# pi-dap 质量问题修复设计（P1/P2）

日期：2026-12-30  
状态：已确认，进入实施

## 背景

针对 `jackice/pi-dap` `develop` 分支 `8cc664e` 的代码质量审阅报告，经静态核实确认以下问题真实存在，需要在保留现有分层结构、权限模型、generation/handle 设计与测试体系的前提下做小范围修复：

- P1-01：适配器启动/连接失败后仅发送 `SIGTERM`，未等待或确认进程组回收。
- P1-02：Node 子调试会话以 `void this.startChild(...)` 启动，缺少在途跟踪、数量限制竞争保护与清理同步。
- P1-03：Pi 工具 `AbortSignal` 未传入调试服务/DAP 请求，取消后仍执行到底，并错误地终止整个会话。
- P1-04：外部 attach 清理前仍可能发送 `terminate` 或 `terminateDebuggee: true`，且未回收自有适配器进程组。
- P2-01：`DapClient.fail()` 未关闭底层传输。
- P2-02：`FrameReader.dispose()` 仅移除 `data` 监听器，其余流监听器残留。

## 目标

1. 修复上述六个问题并补充可重复的回归测试。
2. 不改变既有对外工具 schema、权限模型、DAP 协议帧格式和会话 generation/handle 语义。
3. 取消语义明确区分：
   - `launch`/`attach` 取消：中止启动并完成有界清理，返回结果状态与会话实际状态一致。
   - 只读/查询类操作取消：仅取消当前 DAP 请求，保留仍然有效的调试会话与状态。
   - `status`/`terminate` 不受取消信号中断清理。
4. 外部 attach 清理路径绝不向外部目标发送 `terminate` 或 `terminateDebuggee: true`，但仍回收 pi-dap 自己启动的适配器进程组。
5. 所有失败清理均保留可诊断信息，不静默遗留进程。

## 非目标

- 不重构 DAP 协议层、权限策略层或服务/会话整体架构。
- 不新增运行时依赖。
- 不处理报告中的 P2-03（仓库 CI），该项为仓库治理决策，单独评估。
- 不改变 `startDebugging` 反向请求“立即响应、异步创建子会话”的既有协议行为。

## 详细设计

### P1-01 适配器启动失败清理（`src/adapters/transport.ts`）

- `EstablishResult` 失败分支增加可选 `residual?: string[]`，保留已有 `process?: ManagedProcess`。
- 新增内部清理辅助函数：对已启动的适配器进程组复用 `terminateProcessGroup()`（TERM → 等待 → KILL → 确认）；在 KILL 后仍无法确认时返回 `code: "E_CLEANUP_FAILED"`、残留描述及 `process`。
- `establishTcp()`：
  - endpoint 等待超时/进程提前退出/连接失败/取消后，先 `await` 清理；确认干净后才允许进入下一次尝试。
  - 清理失败时立即返回，不再启动第二次尝试。
  - 将 `options.signal` 透传到 endpoint 等待与 `connectLoopback()`；取消时清理本次启动的进程组并返回 `code: "E_CANCELLED"`。
- `establishStdio()` 改为异步；stdin/stdout 不可用时同样等待并确认进程组回收。
- `AdapterLaunchOptions` 增加 `signal?: AbortSignal`。

### P1-02 Node 子会话生命周期（`src/core/session.ts`）

- 新增 `pendingChildren` 表，记录在途子会话的 `id`、`AbortController` 与 `promise`。
- `onStartDebuggingRequest()` 在同步阶段完成：
  - 检查会话未处于 `terminating`/终态；
  - 检查 `children.size + pendingChildren.size < 4`；
  - 检查目标 id 不与现有/在途目标冲突；
  - 登记 `pendingChildren`，启动 `startChild()`。
- `startChild()`：
  - 接收目标 id 与 `AbortSignal`，用于 `connectLoopback`、`initialize`、`launch`/`attach`、断点配置及 `configurationDone` 请求；
  - 使用 `try/finally` 确保 `initialized` 监听器在所有路径（成功、失败、超时、取消）解绑；
  - 在登记 `children` 或提升根连接之前复查信号与会话状态，确保 `terminating` 后不再注册迟到子会话；
  - 失败时释放已有子客户端，错误由跟踪 promise 的 `.catch()` 转为 `lastEvent`，不产生未处理拒绝。
- `runCleanup()` 开始阶段中止并等待所有在途子会话结束，再清理已登记子目标，确保父会话清理后不出现迟到连接。
- `dispose()` 同样中止在途子会话。

### P1-03 AbortSignal 贯穿

- `DapClient.request()` 已支持 `signal`，复用为唯一取消机制。
- `src/platform/socket.ts`：`connectLoopback()` 增加可选 `signal` 参数；取消时销毁 socket 并拒绝连接请求。
- `src/core/session.ts`：
  - `startLaunch`、`startAttach` 接受可选 `AbortSignal`，透传到 `initialize`、`launch`/`attach`、断点配置与 `configurationDone` 等请求；
  - handshake 检测取消后等待 `requestCleanup()` 完成，返回 `status: "cancelled"`（清理失败返回 `E_CLEANUP_FAILED`），保证返回状态与会话实际状态一致；
  - `setBreakpoint`、`removeBreakpoint`、`syncBreakpoints`、`resume`、`getThreads`、`stackTrace`、`scopes`、`variables`、`evaluate`、`waitForOutput` 接受可选 `AbortSignal` 并透传；取消返回 `status: "cancelled"`、`code: "E_CANCELLED"`，不终止或破坏会话状态。
  - 新增内部 `isCancelledError()` 与取消结果辅助函数。
- `src/core/service.ts`：
  - `launch(input, signal?)`、`attach(input, approval, signal?)`、`execute(input, signal?)` 接受并透传信号；
  - 在产生外部副作用前检查取消（包括适配器启动前）；`launch`/`attach` 在安装会话前若已取消，调用 `finishSession()` 清理并返回取消结果；
  - `launch`/`attach` 调用 `establishConnection` 时传入信号；
  - `terminate`、`status` 忽略取消信号，保证清理完成。
- `src/pi/bridge.ts`：
  - 将 `signal` 传遍 `dispatch()`、`approveAndRetry()`；
  - 删除 dispatch 完成后 `void service.terminate()` 的兜底，取消由服务/会话按操作语义处理；
  - 将 `status === "cancelled"` 纳入 `isError`。

### P1-04 外部 attach 清理语义（`src/core/session.ts`）

- `runCleanup()` 中所有 `terminate` 请求仅在不属于 `externalTarget` 且适配器声明 `supportsTerminateRequest` 时发送。
- 所有子目标、提升后的根连接与主连接的 `disconnect` 统一使用 `terminateDebuggee: !this.externalTarget`。
- 提取自有适配器进程组回收逻辑，外部 attach 分支同样执行：
  - 等待适配器退出，必要时 `terminateProcessGroup()`；
  - 仍存活时报告 `adapter: "failed"` 与残留信息，而不是静默返回 `released`。
- 外部 attach 的 `CleanupResult.target` 保持 `"detached"`（外部目标未被告警/终止）。

### P2-01 协议失败关闭传输（`src/protocol/client.ts`）

- 将 `dispose()` 与 `fail()` 收敛到幂等的内部关闭方法：
  - 设置 `closed` 与最终错误；
  - 拒绝并清理所有 pending；
  - `reader.dispose()`；
  - `writer.end()` 与 `transport.close()`（异常吞掉，不影响原错误）；
  - 通知 close 监听器并清空监听器集合。
- `fail()` 保留原始协议错误作为 `closeError`；后续 `dispose()` 不重复关闭或覆盖错误。

### P2-02 FrameReader 监听器清理（`src/protocol/framing.ts`）

- 将 `data`、`end`、`close`、`error` 监听器保存为绑定字段。
- 新增内部 `detach()` 解绑全部流监听器。
- `dispose()`、自然关闭 `emitClose()`、`fail()` 均调用 `detach()`；`dispose()` 仍清理自身监听器。

## 验收标准

| 项 | 验收 |
|---|---|
| P1-01 | 忽略 SIGTERM 的假适配器在 endpoint 超时、连接失败后进程组被 KILL 回收；清理失败阻止后续尝试；初始化超时路径无残留进程 |
| P1-02 | 并发超过 4 个 `startDebugging` 只登记 4 个子目标；在 initialize/launch 阶段 terminate 无未处理异常、无迟到连接、无残留监听器 |
| P1-03 | launch/attach/evaluate/stack_trace 取消时返回状态与实际一致；查询取消后会话仍可继续使用；launch 取消无适配器残留 |
| P1-04 | 外部 attach 关闭请求日志无 `terminate`、无 `terminateDebuggee: true`；自有适配器进程组被回收 |
| P2-01 | 协议/写入失败后底层 transport close 被调用且关闭幂等、错误保持原始协议错误 |
| P2-02 | FrameReader dispose/关闭/失败后流上不再保留四个监听器 |
| 全局 | `npm run typecheck`、`npm run lint`、`npm run test:unit`、`npm run test:protocol`、`npm run test:integration`、`npm run build` 通过 |
