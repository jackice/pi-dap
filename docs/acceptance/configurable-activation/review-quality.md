# 独立质量审阅

日期：2026-12-02 ｜ 审阅者：OMP `reviewer` / QualityReview ｜ 第一轮结论：FAIL（已修复）；第二轮：无 Blocker/High

## 发现与处理

| 级别 | 发现 | 处理 |
|---|---|---|
| Blocker | 新宿主拒绝旧 DAP 无 serial reply | FIXED：仅拒绝出现但不匹配的 serial；新增新宿主+旧 DAP 交叉用例 |
| High | suppressed 分支冻结 scope | FIXED：抑制期间仍更新 policy scope |
| High | 性能证据使用陈旧 capture，采样在初始化前 | FIXED：每 run 删除 capture、清理 runs、断言 `call===0` 与 30 样本；重跑后 p95≈0.37s、RSS≈206MB |
| High | `ensureService` 单飞不覆盖 startup，并发 launch 可双 Adapter | FIXED：`DebugService.starting` 在首个 await 前登记；并发 launch 单测一个成功、一个 `E_BUSY` |
| Medium | LSP epoch 不可触发 | FIXED，见 review-spec |
| Medium | runner capture 追加污染 | FIXED：fresh capture 断言 |
| Medium | old-host 用例不真实 | FIXED：真实 legacy host fixture + 交叉用例 |
| Medium | scope change 的 teardown 与新建 service 重叠 | FIXED：bridge cleanupTask + residue 保留 service，阻止新 service |
| Medium | `/dap off` 不重试 residue | FIXED：residue 时走 `terminate` 重试 |
| Low | tree/compact/shutdown 不清 pending | FIXED |
| Low | 关键竞态测试缺失 | PARTIAL：新增 off/scope/并发 launch/epoch 测试；干净 deferred 全矩阵仍未覆盖 |

## 第二轮复核（QualityRecheck）

结论：无 Blocker/High；B1、H1–H3、M1/M2/M3/M5/L1 全部 FIXED。M4 由 `whenIdle()` 修复启动窗口，但复核发现并发 cleanup 覆盖与 idle interval 泄漏；已补：

- `disposeService` 对同一 service 复用 `cleanupTask`，避免第二个 no-op dispose 提前清空引用。
- `dispose()` 在 `whenIdle()` 后再次 `stopIdleTimer()`。
- dispose 抛错时记录 residue，阻止不安全重启。

## 最终复核（FinalRecheck）

结论：**PASS**，无 Blocker/High/Medium。

- 并发 dispose 去重：同一 service 只执行一次清理。
- service/root 仅在 `dispose` 成功且无 residue 后清空。
- `whenIdle()` 保证启动窗口内迟到的 install 被同一 dispose 回收。
- `stopIdleTimer()` 在等待启动后再次调用，无 interval 泄漏。
- dispose 抛错登记 residue，`startBlocked` 阻止不安全重启。

非阻塞观察：`recordCleanupFailure` 发生在 `active` 清空后，residue 的 session/adapter 为 `unknown`，不可通过 terminate 重试；与既有不可重试 residue 语义一致。专项单测缺口登记在 L2。


