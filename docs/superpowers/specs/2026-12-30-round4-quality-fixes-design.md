# 第四轮质量修复设计

## 目标

修复第三轮审阅确认的三项剩余问题，不改变现有架构：

1. 多目标调试全局状态与目标状态一致；
2. `acknowledge_detach` 必须经过真实用户确认；
3. 补齐 LSP 协议边界校验。

## 设计

### 多目标状态聚合

- 以现有 `targetStopped` 与 `children` 状态为唯一事实来源。
- 新增私有聚合方法：Root 或任一 Child 暂停时 Session 为 `stopped`，所有目标恢复运行时为 `running`；终态保持不变。
- `continue`、step、`continued` 事件、Child 退出和连接关闭统一调用聚合方法。
- `continue` 成功但未收到 `continued` 事件时，调用 `markTargetRunning()` 更新目标状态，并返回聚合后的 Session 状态。
- 保留现有 `terminating`、`terminated`、`failed`、`cleanup_failed` 的状态语义。

### 外部 detach 人工确认

- 工具参数 `acknowledge_detach` 仍然保留，但不再视为用户确认。
- Bridge 在 `terminate` 且 `acknowledge_detach === true` 时：
  - 无 UI 直接拒绝；
  - 调用现有 `ctx.ui.confirm()` 请求用户确认；
  - 用户拒绝、取消信号触发或确认期间 Service/scope/root/授权失效时，不解除门禁。
- 用户确认后仍由 Service 确保自有进程回收成功，不能绕过资源清理。

### LSP 协议边界

在 `src/protocol/lsp.ts` 内局部对齐 DAP 帧防护：

- 逐行解析header，拒绝重复或非法 `Content-Length`。
- response 不能同时包含 `result` 和 `error`。
- 请求 ID 按实际类型匹配，不使用 `Number()` 模糊转换。
- 先消费完整帧，再对未完成缓冲执行上限检查。

## 非目标

- 不新增运行时依赖。
- 不新增权限框架。
- 不重构调试会话模型。
- 不在本轮引入 CI。
