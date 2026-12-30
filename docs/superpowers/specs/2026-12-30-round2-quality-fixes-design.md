# pi-dap 第二轮质量问题修复设计（P1/P2）

日期：2026-12-30  
基线：`develop` / `f7cf258`  
状态：已确认，进入实施

## 背景

第二轮质量审阅在 `f7cf258` 上确认了 6 项 P1 缺陷和 5 项可落地的 P2 问题。问题集中在权限撤回后的迟到回调、Service 生命周期与残留状态、DAP 写入阻塞、子会话启动结果确认、控制命令映射以及 Java / 进程身份细节。

本轮继续保留现有 `Bridge → DebugService → DebugSession → DapClient → Transport` 分层，不引入新的运行时依赖、状态机框架或权限框架。

## 范围

### 修复项

- P1-01：权限撤销后，等待中的交互授权确认不得再启动调试。
- P1-02：清理失败的进程/会话引用必须进入统一 residue 状态，阻塞重启并允许 `terminate` 重试。
- P1-03：`terminate` / `dispose` 必须中止并等待在途 launch/attach，消除终止后迟到安装。
- P1-04：Node 子会话必须等待并校验自身 launch/attach 响应，失败时回滚提升与登记；各子会话独立等待自己的 `initialized`。
- P1-05：DAP 请求超时与取消必须覆盖写入阻塞阶段，禁止未处理 Promise rejection 和无限挂起。
- P1-06：`step_in` / `step_over` / `step_out` 使用正确的 DAP 命令 `stepIn` / `next` / `stepOut`。
- P2-01：JDT LS 启动、就绪等待与连接阶段接受 `AbortSignal`，取消时回收进程组。
- P2-02：控制操作等待停止事件时传递取消信号，普通 `output` 等事件不得导致提前返回。
- P2-03：`readProcessIdentity()` 读取目标进程实际 UID，而非当前 Pi 进程 UID。
- P2-04：外部 attach 的 disconnect 失败时区分“已确认分离”和“无法确认分离”，返回 `unknown` 并保留残留诊断。
- P2-05：消除启动失败集成测试中 100ms 固定超时造成的抖动。

### 非目标

- P2-06 仓库 CI 不在本轮范围，继续作为独立工程事项。
- 不重构现有模块边界，不新增运行时依赖。
- 不改变工具 schema、权限模型、generation/handle 语义和 DAP 帧格式。

## 详细设计

### P1-01 权限与迟到授权确认

- `Bridge.execute()` 记录发起请求时的 `scopeId`、`root` 和 `service` 实例。
- `Bridge.approveAndRetry()` 在等待确认前后均调用统一的授权有效性检查：
  - 当前 `this.service === service`；
  - `this.root === root`；
  - `this.policy.currentScope === scopeId`；
  - `this.policy.check(scopeId)` 为真；
  - `this.checkWithHost(scopeId)` 为真；
  - `ctx.isProjectTrusted()` 仍为真；
  - `service` 未被 dispose。
- 任一条件失效时直接返回拒绝结果，不执行交互授权写入，也不调用 `service.attach/execute`。
- `DebugService` 增加 `disposed` 标记并暴露只读状态；`startBlocked()` 与关键异步步骤之间复用 `options.checkPermission` 校验宿主权限。
- `dispose()` 开始即标记 disposed 并中止在途启动，防止旧实例被迟到回调复用。

### P1-02 residue 完整传递

- `DebugService.connectionFailure()` 接收适配器 id 与 transport 失败结果；当存在 `residual` 或 `process` 时登记：
  - `residueValue`：`cleanup_failed` 状态与残留信息；
  - `residueProcess`：transport 返回的 `ManagedProcess`。
- `finishSession()` 在清理失败时同时登记 `residueValue` 与 `residueSession`。
- `terminate()` 无 active 时按顺序处理：
  1. `residueSession`：`retryCleanup()`；
  2. `residueProcess`：复用进程组 TERM/KILL/确认回收；
  3. 仅剩不可重试的诊断信息：继续返回 `E_CLEANUP_FAILED`。
- 清理成功才清除对应 residue，`startBlocked()` 在 residue 存在期间阻止 launch/attach。

### P1-03 启动与终止生命周期屏障

- `DebugService` 维护每次启动的内部 `AbortController`，与调用方传入的 `signal` 合并为链接信号；启动结束统一清理链接监听器。
- `launch()` / `attach()` 在 `finally` 中清理 `startTask`、`startController` 与监听。
- `terminate()` 若存在在途启动：
  1. 触发内部 controller 中止；
  2. `await whenIdle()` 等待启动任务收敛；
  3. 再按 active / residue 执行清理并返回真实清理结果。
- `dispose()` 同样先设置 disposed、中止在途启动、等待收敛，再清理 active 与 `jdtlsDispose`。
- 启动流程在产生适配器副作用前及 `install()` 前复查合并信号、disposed 和权限。

### P1-04 子会话启动确认与 initialized 隔离

- `startChild()` 直接监听该子 `DapClient` 的 `initialized` 事件，不再使用父会话共享事件。
- 子连接注册/根连接提升后，继续完成配置并 `await` launch/attach 响应：
  - 响应失败、取消或超时时，撤销 `children` 登记；
  - 若已提升为 `rootClient`，恢复原根客户端和 `rootPromoted`；
  - 解绑事件监听并 `dispose()` 子客户端。
- 仅在 launch/attach 成功后保留目标；失败不作为可查询线程/变量目标。
- `handleChildEvent()` 不再把子会话 `initialized` 广播到父级共享事件。
- 保留现有 `pendingChildren` 数量限制与清理等待。

### P1-05 DAP 写入阻塞处理

- `DapClient.request()`：
  - 先建立 pending 与超时/取消计时器；
  - 调用 `writer.write(frame)` 后立即挂接成功/失败处理，不 `await` 写入完成才等待响应；
  - 写入失败通过 `settle()` 拒绝当前请求；
  - 请求超时或取消可立即拒绝返回，即使底层写入回调永远不返回；
  - 迟到写入失败/成功不会再影响已结算请求，且不会产生未处理 rejection。
- `FrameWriter` 增加基于 `writableLength` 与 `maxQueuedBytes` 的写入缓冲上限保护，避免超时后持续堆积阻塞数据。
- 反向响应写入保持原有行为。

### P1-06 单步命令映射

`DebugSession.resume()` 使用显式映射：

| action | DAP command |
|---|---|
| `continue` | `continue` |
| `pause` | `pause` |
| `step_in` | `stepIn` |
| `step_over` | `next` |
| `step_out` | `stepOut` |

### P2-01 JDT LS 取消链路

- `JdtlsOptions` 增加 `signal?: AbortSignal`。
- `startJdtls()` 在初始化、`waitForReady()`、`executeCommand`、连接前检查取消；LSP 请求/就绪等待与 abort 竞速，取消时抛出取消错误。
- 失败/取消分支 `await terminateProcessGroup()` 回收 JDT LS 进程组；service 将 `E_CANCELLED` 映射为取消结果，并传递 signal。

### P2-02 控制操作事件判断

- 新增 `stateEventSeq`，仅在 `stopped` / `continued` / `terminated` / `exited` 等控制事件递增；`output` 等普通事件不再影响控制操作提前返回。
- `waitForStop()` 接收 `signal`，取消时清理监听并返回；`resume()` 在等待后检查取消并返回 `cancelled`，保留会话。
- `resume()` 使用 `stateEventSeq` 判断是否已收到控制状态变化。

### P2-03 目标进程 UID

- `readProcessIdentity()` 通过 `ps -o uid= -p <pid>` 读取目标进程实际 UID；读取失败时返回 `undefined`（Windows 保持现有 `-1` 语义）。
- 不再使用当前 `process.getuid()` 填充目标身份。

### P2-04 外部 attach 分离确认

- 外部 attach 清理记录所有 `disconnect` 请求是否成功；
- 任一失败或超时时 `target` 返回 `unknown`，并向 `residual` 追加诊断信息，会话进入 `cleanup_failed`；
- 仍回收自有适配器进程组；只有全部 disconnect 成功且适配器回收成功才返回 `detached`。

### P2-05 测试确定性

- `test/integration/transport.test.ts` 的 endpoint 超时用例使用更合理的启动预算，避免 100ms 固定窗口在并发负载下早于 Node fixture 写入 PID。

## 验收标准

| 项 | 验收 |
|---|---|
| P1-01 | 等待 attach 授权确认期间执行 `/dap off`，确认返回后 attach 被拒绝，捕获的旧 Service 无 active session 且不可复用 |
| P1-02 | transport 残留与 handshake 残留均进入 `cleanup_failed`；launch 被阻止；`terminate` 可重试清理，成功后恢复 |
| P1-03 | 慢启动期间 `terminate()` 等待并中止启动，返回后 launch 结果为 cancelled，无迟到 active session |
| P1-04 | 子会话 launch 失败后 root 提升与 children 登记回滚；并发子会话 initialized 互不唤醒 |
| P1-05 | 写入回调永不返回时，请求按超时/取消立即 reject，无 unhandledRejection |
| P1-06 | `step_in` / `step_over` / `step_out` 分别发送 `stepIn` / `next` / `stepOut` 并成功返回 |
| P2-01 | JDT LS 启动等待期间取消会结束等待并清理进程组 |
| P2-02 | 控制操作等待停止时收到普通 output 不提前返回；取消等待返回 cancelled 且会话保留 |
| P2-03 | 目标身份 UID 来自目标进程本身；现有受控 attach 测试通过 |
| P2-04 | disconnect 失败时 cleanup 返回 `target: unknown` 与非空 residual |
| P2-05 | 启动失败集成测试连续运行稳定，不依赖 100ms 窗口 |
| 全局 | `npm run typecheck`、`npm run lint`、`npm run test:protocol`、`npm run test:unit`、`npm run test:integration`、`npm run build` 通过；可用的真实适配器 E2E 通过 |
