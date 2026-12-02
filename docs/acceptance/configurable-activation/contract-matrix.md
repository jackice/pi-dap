# 可配置启用验收矩阵（pi-dap，阶段性）

日期：2026-12-02 ｜ 状态：**部分验收，未发布**

证据：unit 测试、真实 Pi 1.7.0 faux provider 首轮探针（隔离 workspace/agentDir、生产宿主源码）。

## 测试命令结果

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | PASS |
| `npm run lint` | PASS（仅既有 control-regex warning） |
| `npm run test:unit` | PASS 61 tests |
| `npm run test:protocol` | PASS 8 tests |
| `npm run test:integration` | PASS 19 tests |
| `npm run build` | PASS |
| 真实 Pi `enabled=true`，host-first，无 `--dap` | PASS：两次请求均为 `["debug"]`，`status: ok, state: terminated` |
| 真实 Pi `enabled=true`，dap-first，无 `--dap` | PASS：同上 |
| 真实 Pi `enabled=false` | PASS：`[]` |
| 真实 Pi `enabled=true` + `PI_DAP_HOST_ROLE=restricted` | PASS：`[]` |
| 旧宿主（无协议）`enabled=true` | PASS：`[]`（不获得配置意图） |
| 旧宿主（无协议）`--dap` | `[]`（无 host check，按原 fail-closed 语义） |

## 矩阵

| ID | 结果 | 证据 |
|---|---|---|
| C01 无配置 | PARTIAL | 单测；真实 Pi missing 未单列（旧宿主用例间接覆盖） |
| C02 空对象 | PASS | `parseConfig` 测试 |
| C03 `enabled=false` | PASS | 真实 Pi 探针；手动 on 单测 |
| C04 `enabled=true` | PASS | 真实 Pi 双顺序探针 |
| C05 非法 enabled 类型 | PASS | `config.test.ts` |
| C06 无效 JSON/非对象根 | PASS | `config.test.ts` |
| C07 flag/SDK 与用户 false | PASS | 单测 legacy/SDK 路径 |
| C08 非默认 agentDir | PARTIAL | 单测显式 agentDir；CLI/环境变量覆盖 NOT_RUN |
| C09 两扩展独立 | NOT_RUN | 联合 runner 未实现 |
| C10 运行中改配置 | NOT_RUN | — |
| C11 true 后手动 off | PASS | 单测（suppressed serial + 工具隐藏） |
| C12 false 后手动 on/off | PASS | 既有单测 |
| C13 new/resume/fork | PARTIAL | new 双顺序探针；resume/fork NOT_RUN |
| C14 `/reload`/扩展移除 | NOT_RUN | — |
| C15 20 Session 循环 | NOT_RUN | — |
| C16 旧格式配置 | PASS | 既有 unit/protocol/integration |
| D01 true + 允许宿主 | PASS | 真实 Pi 双顺序 |
| D02 无宿主/缺失 reply/畸形 scope | PASS | 单测无宿主/错误 scope；畸形消息单测 |
| D03 restricted/Plan/readonly/untrusted | PARTIAL | restricted 真实探针；其他模式 NOT_RUN |
| D04 host-first/dap-first ×10 | PARTIAL | 各 1 次真实探针 + 单测；10 次重复 NOT_RUN |
| D05 reconcile 与配置读取顺序 | PASS | 单测双顺序 |
| D06 重复 eligible reconcile | PASS | 既有幂等单测；`setIntent` 去重 |
| D07 初次 deny 后 allow | PARTIAL | suppress 逻辑实现；专项 allow 序列 NOT_RUN |
| D08 pending 期间 off/compact/tree | PARTIAL | 既有 compact/tree 撤销单测；pending 专项 NOT_RUN |
| D09 配置读取/ensureService 竞态 | PARTIAL | epoch/scope 复查实现；受控 deferred 测试 NOT_RUN |
| D10 旧 scope reply 后到 | PASS | stale scope / stale serial 单测 |
| D11 并发首次 status/launch | PARTIAL | single-flight 实现；并发专项 NOT_RUN |
| D12 status 不启动 Adapter | PASS | 单测 `createService` 延迟构造；真实 status |
| D13 首次 launch 才启动 | PASS | 既有 launch 单测 |
| D14 启动失败/回收失败 | PASS | 既有 service-retry/auth 单测 |
| D15 未授权 attach/headless | PASS | 既有 service-auth 单测 |
| D16 交互 attach 确认 | PASS | 既有单测 |
| D17 preauthorization 过期/不匹配 | PASS | 既有单测 |
| D18 evaluate 授权 | PASS | 既有单测 |
| D19 确认弹窗期间撤销 | PARTIAL | 既有 generation 校验；专项竞态 NOT_RUN |
| D20 启动中 off/revoke/tree/compact | PARTIAL | 既有 cleanup 单测；启动中专项 NOT_RUN |
| D21 dispose 失败/残留 | PASS | 既有 service-retry 单测 |
| D22 项目 `.pi/dap.json` | PASS | 未读取项目配置（代码路径） |
| D23 DAP 零 setActiveTools | PASS | 代码路径 + 真实宿主 |
| D24 子代理 restricted | NOT_RUN | — |
| D25 旧 CLI/SDK 行为 | PASS | legacy host 单测；真实旧宿主 fail-closed |

## 未完成项

- 跨 runner 清理登记/屏障、transport 全分支回收、1 MiB 配置读取边界未实现。
- 10 次双顺序重复、resume/fork/reload、子代理、真实 serializer、真实工具链、性能与回滚证据未采集。
- 独立 reviewer 未执行。
