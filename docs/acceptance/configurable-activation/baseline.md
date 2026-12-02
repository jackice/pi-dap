# 可配置启用基线（pi-dap）

日期：2026-12-02

## 源码基线

| 项目 | 值 |
|---|---|
| 仓库 | `jackice/pi-dap` |
| 分支 | `develop` |
| commit | `942d369747118577ca6c49e49e5edf21482f6314` |
| 包版本 | 0.4.2 |
| 工作树 | 干净 |

## 运行环境

| 项目 | 值 |
|---|---|
| OS | macOS 25.6.0 (darwin), arm64 |
| Node | v25.9.0 |
| npm | 11.15.0 |
| Pi | 1.7.0 |

## 生产宿主基线

| 项目 | 值 |
|---|---|
| dotfiles commit | `9dc2923e7aaa88ea6df1aacec14e8ac23128ae59` |
| 宿主文件 | `pi/.pi/agent/extensions/dap-host-policy.ts` |
| SHA-256 | `802e899f63545b2e7cb3338e93228f22a7ef093c5794fd08f14ed1826f301cd3` |
| 已部署副本 | `~/.pi/agent/extensions/dap-host-policy.ts`，SHA-256 相同 |

## 基线测试

| 命令 | 结果 |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm run test:unit` | 7 files / 48 tests passed |

## 现有行为要点

- `DapConfig` 无 `enabled`；`loadUserConfig` 仅读 `agentDir/dap.json`，不读项目配置。
- `debug` 为 direct exposure、`defaultActive=false`，`prepareLoadout` 使用 `policy.canDeclare()` 隐藏声明。
- `session_start` 意图来自 SDK `options.enabled === true` 或 startup 时 flag/`--dap`；随后 `syncWithHost` 可能在 host 已 reconcile 时调用 `ensureService`。
- 宿主 `dap-host-policy.ts` 是唯一调用 `setActiveTools` 的模块；reconcile v1 消息当前只有 `scopeId`/`eligible`/`reply`。
- 自动启用路径不得无 `ctx` 创建 service，不得绕过宿主 eligible、scope、trust、attach/evaluate 授权。
