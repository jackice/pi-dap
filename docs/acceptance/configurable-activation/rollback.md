# 回滚演练（pi-dap）

日期：2026-12-02 ｜ 隔离 workspace/agentDir，使用基线 0.4.2 构建与旧宿主副本。

## 1. Session 内紧急禁用

`/dap off` 立即撤销意图、隐藏 `debug` 并清理本进程资源；`/dap status` 显示 `dap disabled; session: terminated`。`/new` 后按配置重新启用。
证据：`lifecycle/tui-03-off.txt`、`lifecycle/tui-04-new.txt`。

## 2. 配置回退

- `enabled` 改为 `false`：首轮 `[]`（runner `disabled`）。
- 删除字段：首轮 `[]`（runner `missing`）。
- 旧宿主 + `enabled=true`：首轮 `[]`；旧宿主（v1 无 serial）+ `--dap` 保留显式路径，首轮 `["debug"]`（runner `old-host-config` / `old-host-flag`）。
- 无协议宿主 + `--dap`：fail closed（runner `no-protocol-host-flag`）。

## 3. 版本回退到既有 0.4.2 构建

基线 dist + 基线宿主：`enabled=true` 无 flag 时首轮 `[]`；`--dap` 首轮 `["debug"]`。协议无 serial 的旧组合仍按旧语义工作；新宿主也接受旧 DAP 缺省 serial 的 reply（仅拒绝出现但不匹配的 serial）。

## 4. 旧 parser 遇到新字段

旧版本忽略未知 `enabled`，不自动启用；移除字段即可恢复默认关闭。

## 5. 隔离安装前缀

`npm pack` 产物安装到独立 prefix，并以 `PI_CODING_AGENT_DIR` 隔离注册；首轮 `["debug"]` 通过。回退顺序：先关闭配置 → 恢复两个扩展旧 tarball → 恢复旧宿主；不删除其他用户配置、不杀外部进程。
