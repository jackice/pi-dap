import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const DEBUG_TOOL = "debug";
const CHANNEL_RECONCILE = "pi-dap:policy:v1:reconcile";
const CHANNEL_CHANGED = "pi-dap:policy:v1:changed";
const CHANNEL_CHECK = "pi-dap:policy:v1:check";

interface ReconcileReply {
  scopeId: string;
  enabled: boolean;
}

/**
 * 主会话宿主策略：唯一调用 setActiveTools 的模块。
 * 角色默认为 Coding 主会话；受限角色通过 PI_DAP_HOST_ROLE 显式关闭。
 */
export default function dapHostPolicy(pi: ExtensionAPI): void {
  let scopeId = randomUUID();
  let eligible = process.env.PI_DAP_HOST_ROLE !== "restricted";
  let baseTools: string[] | undefined;

  const refreshBase = (): void => {
    const active = pi.getActiveTools();
    const withoutDebug = active.filter((name) => name !== DEBUG_TOOL);
    // 第一次重算以当前非 DAP 选择为基线；之后保留其他扩展的增删。
    baseTools = withoutDebug;
  };

  const applyTools = (enabled: boolean): void => {
    const current = pi.getActiveTools();
    const base = baseTools ?? current.filter((name) => name !== DEBUG_TOOL);
    const desired = enabled ? [...base.filter((name) => name !== DEBUG_TOOL), DEBUG_TOOL] : base.filter((name) => name !== DEBUG_TOOL);
    const same = current.length === desired.length && current.every((name, index) => desired[index] === name);
    if (!same) pi.setActiveTools(desired);
  };

  const reconcile = (): void => {
    refreshBase();
    let reply: ReconcileReply | undefined;
    pi.events.emit(CHANNEL_RECONCILE, {
      scopeId,
      eligible,
      reply: (value: unknown) => {
        if (reply !== undefined) return;
        if (typeof value !== "object" || value === null) return;
        const record = value as Record<string, unknown>;
        if (record.scopeId !== scopeId || typeof record.enabled !== "boolean") return;
        reply = { scopeId, enabled: record.enabled };
      },
    });
    applyTools(eligible && reply?.enabled === true);
  };

  const rotateScope = (): void => {
    applyTools(false);
    scopeId = randomUUID();
    reconcile();
  };

  pi.events.on(CHANNEL_CHANGED, (value) => {
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    if (record.scopeId !== scopeId) return;
    reconcile();
  });

  pi.events.on(CHANNEL_CHECK, (value) => {
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    if (record.scopeId !== scopeId || typeof record.reply !== "function") return;
    (record.reply as (answer: unknown) => void)({ scopeId, eligible });
  });

  pi.on("session_start", async (event, ctx) => {
    eligible = eligibility(ctx);
    baseTools = undefined;
    if (event.reason !== "startup") {
      applyTools(false);
      scopeId = randomUUID();
    }
    reconcile();
  });

  pi.on("session_tree", async () => {
    rotateScope();
  });

  pi.on("session_before_compact", async () => {
    rotateScope();
  });

  pi.on("before_agent_start", async (_event, ctx) => {
    eligible = eligibility(ctx);
    reconcile();
  });

  pi.on("session_shutdown", async () => {
    applyTools(false);
  });

  function eligibility(ctx: ExtensionContext): boolean {
    if (process.env.PI_DAP_HOST_ROLE === "restricted") return false;
    return ctx.isProjectTrusted();
  }

}
