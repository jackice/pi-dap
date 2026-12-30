# pi-dap 第三轮质量问题修复设计（P1/P2）

日期：2026-12-30  
基线：`develop` / `1440580`  
状态：已确认，进入实施

## 背景

第三轮审阅在 `1440580` 上确认了 6 项 P1 缺陷和 5 项可落地的 P2 问题。问题集中在授权代际绑定、清理任务屏障、外部 attach 不确定状态恢复、控制状态一致性、LSP 异常隔离以及 JDT LS 清理结果传递。

本轮继续保留现有 `Bridge → DebugService → DebugSession → DapClient → Transport` 分层；只修复生命周期与协议边界，不引入新的运行时依赖、状态机框架或权限框架。

## 范围

### 修复项

- P1-01：evaluate 授权确认绑定发起请求时的调试会话 generation 与 sessionId；等待期间会话变化必须拒绝，不得把授权授予新会话。
- P1-02：`terminate()`、`dispose()` 与自动清理共享同一个清理任务；并发调用等待同一结果，清理任务覆盖 Session 清理、JDT LS 清理、residue 登记与结果返回。
- P1-03：区分 owned 资源未回收与外部 detach 结果无法确认；外部 detach 不应因已关闭客户端反复失败，并提供人工核验后的显式恢复路径；清理成功且残留解除后，Bridge 不得复用已 disposed 的 Service。
- P1-04：单步、暂停和继续的控制结果与 Session / 线程状态保持一致；等待停止只接受目标目标的 `stopped` 事件，`continued` 或其他目标事件不得提前结束等待；超时后状态同步为运行中。
- P1-05：LSP 客户端校验 JSON-RPC 帧结构与字段类型，解析异常进入统一 fail 流程，禁止异常逃逸到 Pi 主进程。
- P1-06：JDT LS 的 dispose 返回清理结果；Service 检查并合并 JDT LS 清理失败，登记 residue 并允许 `terminate` 重试。
- P2-01：线程 `exited` 事件从线程表、线程缓存与路由目录中移除目标，而不是继续写入。
- P2-02：子会话关键配置请求（`setExceptionBreakpoints`、`setBreakpoints`、`configurationDone`）失败时显式回滚启动，不再静默忽略。
- P2-03：evaluate 本地取消时明确提示“仅取消本地等待，目标端可能继续执行”，不把取消等同于撤销远端副作用。
- P2-04：LSP 与 DAP 统一基础校验、头/帧/缓冲区上限以及流监听器释放；`dispose`/`fail` 后不保留监听器。
- P2-05：清理 lint 警告：删除未使用变量，为有意匹配控制字符的正则添加局部说明。

### 非目标

- P2-06 仓库 CI 门禁继续作为独立工程事项，不混入本轮运行时修复。
- 不重构现有模块边界，不新增运行时依赖。
- 不改变 DAP 帧格式、现有权限模型、handle/generation 语义或默认工具行为。
- 不新增调试动作；仅给现有 `terminate` 增加可选 `acknowledge_detach` 字段用于外部 detach 未确认状态的人工核验恢复。

## 详细设计

### P1-01 授权与调试代际绑定

- `Bridge.approveAndRetry()` 在等待确认前捕获：
  - `service.generation`；
  - `service.session?.sessionId`（evaluate）；
  - attach 目标代际 `service.generation + 1`。
- evaluate 确认返回后要求：
  - 当前 Service 仍等于发起请求的 Service；
  - `service.generation` 与 `service.session?.sessionId` 仍与请求前一致；
  - scope、root、host 许可和项目信任仍有效。
- attach 确认返回后还要求 `service.generation + 1` 未变化且当前没有活跃会话。
- 通过校验后使用请求前捕获的 generation 写入 `policy.authorizeEvaluate` / `authorizeAttach`，不使用确认完成时的当前 generation。

### P1-02 统一 Service 清理屏障

- `DebugService` 维护单一 `cleanupTask: Promise<DebugResult<CleanupResult>>`。
- 所有清理入口（`terminate()`、`dispose()`、Session 自动 cleanup 事件、空闲清理）都通过同一方法启动或加入该任务：
  - 清理任务内依次执行 Session 清理、JDT LS 清理、失败 residue 登记；
  - 清理过程中 `active` 立即失效，但 `cleanupTask` 保留到结果落地；
  - 并发 `terminate()` / `dispose()` 直接等待同一任务，不因 `active === undefined` 提前返回成功。
- 自动 cleanup 事件不再自行登记 residue 或并发调用 `jdtlsDispose`，统一交给清理任务。
- `dispose()` 标记 disposed、中止在途启动、等待启动收敛，然后等待/启动清理任务。
- 清理任务的 residue 重试也复用同一 `cleanupTask` 屏障，避免并发重试。

### P1-03 外部 detach 恢复与已 disposed Service 复用

#### 外部 detach 未确认

- `DebugSession` 记录外部 detach 失败信息（按 disconnect 目标去重），重试清理时：
  - 已关闭的客户端不再发送 `disconnect` 请求，避免产生 `client disposed` 噪声；
  - 仍尝试回收自有适配器进程组；
  - 保留原始 disconnect 失败诊断，返回 `target: "unknown"` 且不伪造 `detached`。
- `DebugService` 对 residue 区分：
  - owned 资源未回收（adapter failed / process residue）：继续允许 `terminate` 重试实际清理；
  - 自有资源已释放但外部 detach 未确认（adapter released + target unknown）：不重复调用已 dispose 的客户端；返回明确诊断并提示人工核验。
- 现有 `terminate` 增加可选 `acknowledge_detach?: boolean`：
  - 未确认且未提供该标志：返回 `E_CLEANUP_FAILED`，残留信息说明需人工核验目标后携带 `acknowledge_detach: true` 重试；
  - 人工核验并显式提供该标志：清空门禁，返回 `status: "ok"`、`target: "unknown"`，附带 warning 说明目标分离未由适配器确认；
  - 该标志不得绕过 owned 资源回收失败。

#### Bridge 不复用已 disposed Service

- `Bridge.createServiceFor()`：
  - 有 residue 时继续保留旧 Service 仅用于清理重试；
  - residue 已解除且 `service.isDisposed` 时清空 `service/root`，重新创建新 Service；
  - 未 disposed 且工作区未变化时保持复用。

### P1-04 控制状态一致性

- 用按目标记录的停止序号替代全局 `stateEventSeq` / `lastStopTargetId` 判定：
  - 根目标与每个子目标分别维护 stopped 序号与 stopped 状态；
  - `waitForStop()` 只接受指定 target 的 `stopped` 事件，忽略其他目标事件、`continued` 与普通 output。
- `resume()` 流程：
  - 请求前记录目标 stopped 序号；
  - 响应后如目标已停止则直接返回控制结果；
  - `continue` 将目标与 Session 同步为 running；
  - `step_in` / `step_over` / `step_out` / `pause` 先将目标标记为 running，再等待该目标的 stopped；
  - 等待超时或取消后不再返回与 Session / 线程状态矛盾的 `running`，而是先同步目标状态再返回一致结果。
- `controlOutcome()` 的 Session 状态与线程列表来自同一份已同步状态。

### P1-05 LSP 协议防护

- `LspClient.onData()` 只解析对象消息：
  - 拒绝 null、数组、非对象；
  - 校验 `jsonrpc === "2.0"`；
  - `id` 仅允许 string 或 finite number；
  - `method` 若存在必须为非空 string；
  - response 的 `error` 若存在必须是对象且 `code: number`、`message: string`；
  - 校验失败统一调用 `fail()`，不抛出到 stream 回调。
- `fail()` 清理 pending、清除缓冲、移除 input/output 上的所有监听器；重复 dispose 幂等。
- 保持 header 8 KiB、frame 8 MiB 上限，并对累计缓冲增加上限保护。

### P1-06 JDT LS 清理结果传递

- `JdtlsSession.dispose()` 返回 `{ clean: boolean; residual: string[] }`。
- 启动失败清理与已启动会话清理均检查 `clean`：
  - `clean === false` 时返回 `E_CLEANUP_FAILED` 或用 `recordProcessResidue("java", process, message)` 登记；
  - 保留 `residueJdtlsDispose` 回调供 `terminate` 重试；
  - 合并 Session 清理与 JDT LS 清理的 residual，不丢失任一侧失败。
- Java launch/attach 的所有失败与取消分支统一使用同一 JDT LS 清理检查 helper。

### P2-01 线程退出清理

- 根目标与子目标的 `thread` 事件中，`reason === "exited"` 时：
  - 删除线程表中的记录；
  - 清空或移除线程缓存中的对应项；
  - 删除 `threadDirectory` 路由与子目标的 `syntheticThreads` 映射。
- 后续线程查询、栈查询不能再命中已退出线程。

### P2-02 子会话配置失败

- `startChild()` 中 `setExceptionBreakpoints`、`setBreakpoints` 与 `configurationDone` 不再 `.catch(() => undefined)`；失败进入现有 catch 回滚流程，撤销 children 登记与根提升并关闭子客户端。
- 取消错误同样触发回滚，不留下 pending。

### P2-03 evaluate 本地取消说明

- `DebugSession.evaluate()` 在 `E_CANCELLED` 时返回 `warnings`：说明取消只停止本地等待，已发送到适配器的表达式可能继续执行。
- 不改变 evaluate 授权策略与会话存活。

### P2-04 协议资源释放一致性

- `LspClient` 保存绑定监听器并在 `fail()` / `dispose()` 中全部移除；
- 对 header/frame/缓冲执行与 DAP FrameReader 同等级别的上限检查。

### P2-05 Lint 清理

- 删除 `test/fixtures/fake-multi-adapter.mjs` 中未使用的 `breakpoints` 变量。
- `src/pi/renderer.ts` 与 `src/core/session.ts` 的控制字符正则前添加局部 `oxlint-disable-next-line` 说明，保留有意行为。

## 验收标准

| 项 | 验收 |
|---|---|
| P1-01 | 会话 A 的 evaluate 确认挂起期间终止 A、启动 B、确认返回：旧确认被拒绝，B 的 evaluate 仍需授权 |
| P1-02 | 慢清理期间并发 `terminate` / `dispose` 必须等待同一清理结果，不得提前返回 ok；失败结果对两个调用方一致 |
| P1-03 | 外部 disconnect 失败保留原始诊断且不再出现 client disposed；`acknowledge_detach` 可在人工核验后清空门禁；`/dap off` 清理失败后重试成功，下一次 launch 创建新 Service 并成功 |
| P1-04 | `continued` 后延迟 `stopped` 的 step 等待完整停止；step 超时返回 state 与 session/thread 状态一致；停止事件按目标隔离 |
| P1-05 | 畸形 LSP JSON/RPC 帧不抛异常逃出回调，pending 被拒绝，监听器释放 |
| P1-06 | JDT LS dispose 失败返回/登记 `E_CLEANUP_FAILED` 与 residue，`terminate` 重试成功后可恢复 |
| P2-01 | `thread exited` 后线程表、缓存与路由均不包含该线程 |
| P2-02 | 子会话 configurationDone 失败后不会保留 children 或根连接提升 |
| P2-03 | evaluate 取消结果包含远端副作用提示 |
| P2-04 | LSP 监听器释放测试通过；DAP 协议测试不回退 |
| P2-05 | `npm run lint` 无警告 |
| 全局 | `npm run typecheck`、`npm run lint`、`npm run build`、`npm run test:protocol`、`npm run test:unit`、`npm run test:integration` 通过；可用真实适配器 E2E 通过 |
