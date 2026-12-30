# 第四轮质量修复 Implementation Plan

> **For OMP 原生执行层:** REQUIRED CONSUMER: OMP 原生执行层。按任务逐项执行本计划，步骤使用 checkbox（`- [ ]`）语法追踪。

**Goal:** 修复多目标状态聚合、外部 detach 用户确认和 LSP 协议边界三项问题。

**Architecture:** 保留现有分层，仅在 `DebugSession`、`Bridge` 和 `LspClient` 内做局部收敛，不新增依赖或框架。

**Tech Stack:** TypeScript、Node.js streams、Vitest。

## Global Constraints

- 不改变现有 DAP 请求语义和外部目标永不发送终止信号的约束。
- 任何解除外部 detach 门禁的路径都必须经过真实用户确认。
- LSP 协议异常必须通过现有 `fail()` 收敛并释放 pending 与监听器。
- 所有行为变化必须有确定性回归测试。

## 文件结构规划

- `src/core/session.ts` — 统一多目标状态聚合，更新 continue/step/事件/退出路径。
- `src/pi/bridge.ts` — 为 `acknowledge_detach` 增加 `ctx.ui.confirm()` 用户确认边界。
- `src/protocol/lsp.ts` — 补齐 header 校验、响应互斥校验、ID 类型匹配和完整帧优先解析。
- `test/fixtures/fake-multi-adapter.mjs` — 增加多目标状态测试模式。
- `test/integration/multi-target.test.ts` — 覆盖 Root/Child 继续、退出和状态聚合。
- `test/unit/bridge.test.ts` — 覆盖 detach 确认、拒绝和无 UI 场景。
- `test/protocol/lsp.test.ts` — 覆盖重复 Content-Length、result/error 同时存在、字符串 ID、合并大帧。

---

### Task 1: 多目标状态聚合

**Files:**
- Modify: `src/core/session.ts`
- Modify: `test/fixtures/fake-multi-adapter.mjs`
- Test: `test/integration/multi-target.test.ts`

**Acceptance:**
- Root 暂停、Child 继续后 Session 仍为 `stopped`。
- Root 继续、Child 暂停后 Session 仍为 `stopped`。
- 所有目标继续后 Session 为 `running`。
- 唯一暂停的 Child 退出后按剩余目标重新计算状态。
- 控制请求成功但无 `continued` 事件时目标状态仍正确更新。

- [ ] 增加聚合模式 fixture 场景。
- [ ] 在 `session.ts` 增加私有聚合方法并统一调用。
- [ ] 运行 `npx vitest run test/integration/multi-target.test.ts`。

### Task 2: 外部 detach 用户确认

**Files:**
- Modify: `src/pi/bridge.ts`
- Test: `test/unit/bridge.test.ts`

**Acceptance:**
- `terminate` 携带 `acknowledge_detach: true` 时触发 `ctx.ui.confirm()`。
- 无 UI 或用户拒绝时不调用 Service 解除门禁。
- 用户确认后仍按原路径交给 Service 校验自有进程回收。

- [ ] 在 Bridge 中拦截并确认 `acknowledge_detach`。
- [ ] 增加确认、拒绝、无 UI 回归测试。
- [ ] 运行 `npx vitest run test/unit/bridge.test.ts`。

### Task 3: LSP 协议边界

**Files:**
- Modify: `src/protocol/lsp.ts`
- Test: `test/protocol/lsp.test.ts`

**Acceptance:**
- 重复 `Content-Length`、同时包含 `result`/`error` 的 response 被拒绝。
- 字符串 ID 不匹配数字请求 ID。
- 合并的合法大帧不会被缓冲上限提前拒绝。
- 协议失败后 pending 请求和流监听器被释放。

- [ ] 重构 header/frame 解析。
- [ ] 修正响应校验和 ID 匹配。
- [ ] 增加协议回归测试。
- [ ] 运行 `npx vitest run test/protocol/lsp.test.ts`。

### Task 4: 收口验证与提交

- [ ] 运行 `npm run typecheck && npm run lint && npm run build`。
- [ ] 运行 `npm run test:protocol && npm run test:unit && npm run test:integration`。
- [ ] 检查 diff 并仅提交本轮相关文件，推送 `develop`。
