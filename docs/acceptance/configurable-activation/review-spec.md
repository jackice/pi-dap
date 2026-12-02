# 独立规格审阅

日期：2026-12-02 ｜ 审阅者：OMP `reviewer` / SpecReview ｜ 第一轮结论：FAIL（已修复）；第二轮：7 条 FIXED，新增 starting 窗口 HIGH 已修复

## 发现与处理

| 级别 | 发现 | 处理 |
|---|---|---|
| High | Legacy v1 宿主下 `/dap off` 被同一 `changed` 触发的 reconcile 重新授权 | FIXED：off/tree/compact/shutdown 清 `pendingIntent`/`pendingIntentExplicit`；legacy 路径不会复用显式 off |
| High | suppressed 分支不刷新 scope，tree/compact 后显式 `/dap on` 永久失败 | FIXED：抑制分支仍 `policy.reconcile` 当前 scope，只抑制意图 |
| Medium | LSP epoch 在串行任务内捕获/递增，永远无法失效在途启用 | FIXED：`disable()` 入口同步递增；`session_start` 读配置前捕获；新增 deferred `loadConfig` + off 单测 |
| Medium | old-host 验收 stub 不是真实旧宿主，`old-host-flag` 期望错误 | FIXED：新增 `legacy-host-policy.ts`（基线宿主），flag=true/config=false；另列无协议宿主用例 |
| Low | L14 矩阵声称有 epoch 单测但不存在 | FIXED：新增单测并更新矩阵 |
| Low | 新宿主拒绝旧 DAP 无 serial reply，破坏发布顺序 | FIXED：仅拒绝“出现但不匹配”的 serial |
| Low | configuration 宿主示例仍为 legacy | FIXED：示例递增 serial、携带并校验 sessionSerial |

## 已核对通过（第一轮）

LSP 严格布尔、项目否决、SDK/flag 兼容、Plan Mode/trust/残留检查；DAP 严格布尔、忽略项目配置、host-first/dap-first、未来/旧 serial、延迟 service、无 ctx 创建、attach/evaluate 授权；宿主 serial 与 active tools 所有权。

## 重审

SpecRecheck：7 条全部 FIXED；发现 starting 窗口孤儿回归，已用 `whenIdle()` 修复。最终状态见 `acceptance.md`。
