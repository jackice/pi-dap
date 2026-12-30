# 第五轮质量修复设计

## 目标

修复第五轮审阅确认的三项边界问题，保持现有架构不变：

1. `continue` 成功但没有 `continued` 事件时同步目标线程状态；
2. 外部 detach 确认绑定到具体 residue 身份并限制为待确认门禁；
3. LSP 识别非法 `Content-Length` header 名称并拒绝。

## 设计

### continue 无 continued 事件

- 移除 `markTargetRunning(targetId, false)` 的线程同步跳过，恢复统一的线程状态更新。
- `continue` 返回聚合后的 Session 状态与线程列表。
- `stackTrace` 在按线程状态筛选前先校验显式线程对应的 cursor，保持旧 cursor 返回 stale 的语义。

### 外部 detach 确认绑定

- `DebugService` 暴露 `pendingExternalDetach`，仅当存在外部目标且清理结果为 `released / unknown` 时返回 `{ sessionId, adapter }`。
- Bridge 仅在存在待确认外部 detach residue 时进入确认流程。
- 确认前捕获 residue 身份，确认后重新校验 Service、scope、root、授权和 residue 身份；任何变化都拒绝本次 `acknowledge_detach`。

### LSP Content-Length 校验

- 先按 header 名称识别 `Content-Length`（大小写不敏感），再做严格数字校验和重复校验。
- 非法值不能被当作普通 header 忽略。

## 非目标

- 不新增运行时依赖或权限框架。
- 不扩展为通用 LSP 客户端。
- 不调整发布与 CI 策略。
