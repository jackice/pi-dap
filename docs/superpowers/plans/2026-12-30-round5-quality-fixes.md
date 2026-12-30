# 第五轮质量修复 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 收敛第五轮审阅确认的三项边界问题。

**Architecture:** 仅修改 `DebugSession`、`DebugService`、`Bridge` 和 `LspClient` 的局部契约。

**Tech Stack:** TypeScript、Vitest、Node.js streams。

## Global Constraints

- 保持现有调试架构和权限模型不变。
- 所有修复增加确定性回归测试。
- 外部目标仍然不会被 pi-dap 终止。

## 文件结构规划

- `src/core/session.ts` — `continue` 线程同步与 stale cursor 判定顺序。
- `src/core/service.ts` — 暴露待确认外部 detach residue 身份。
- `src/pi/bridge.ts` — 绑定 residue 身份的用户确认。
- `src/protocol/lsp.ts` — 严格识别 `Content-Length` header 名称。
- `test/integration/session.test.ts` — 无 `continued` 事件线程状态断言。
- `test/integration/multi-target.test.ts` — 多目标继续时目标与线程状态断言。
- `test/unit/bridge.test.ts` — detach 确认门禁、拒绝、无 UI、迟到确认竞态。
- `test/protocol/lsp.test.ts` — 非法 Content-Length 与合法头并存。

---

### Task 1: continue 无事件线程状态同步

- [ ] 修改 `resume("continue")` 调用统一目标状态更新。
- [ ] 调整 `stackTrace` 的 cursor 校验顺序，保留旧 cursor 的 `stale` 结果。
- [ ] 运行 `npx vitest run test/integration/session.test.ts test/integration/multi-target.test.ts`。

### Task 2: 外部 detach 确认绑定 residue

- [ ] 在 `DebugService` 增加 `pendingExternalDetach`。
- [ ] Bridge 确认前后校验 residue 身份与授权。
- [ ] 运行 `npx vitest run test/unit/bridge.test.ts`。

### Task 3: LSP 畸形 Content-Length

- [ ] 重写 header 名称和值解析。
- [ ] 增加回归测试并运行 `npx vitest run test/protocol/lsp.test.ts`。

### Task 4: 收口验证与提交

- [ ] 运行 `npm run typecheck && npm run lint && npm run build`。
- [ ] 运行 `npm run test:protocol && npm run test:unit && npm run test:integration`。
- [ ] 提交相关文件并推送 `develop`。
