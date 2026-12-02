# 独立质量审阅（第一轮）

日期：2026-12-02 ｜ 审阅者：OMP `reviewer` / QualityReview ｜ 结论：**FAIL（已修复，待重审）**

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

## 保留说明

- D24 子代理 restricted 真实会话：NOT_RUN。
- macOS Go/Rust PID attach：环境限制，代码未改。
- 跨 runner 清理登记、1 MiB 配置读取硬化：计划内遗留，未宣称完成。
