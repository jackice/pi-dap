import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDapExtension } from "./pi/bridge.js";

export { createDapExtension, DEBUG_PARAMETERS, type DapExtensionOptions, type DebugToolParams } from "./pi/bridge.js";
export { DebugService, type ServiceOptions } from "./core/service.js";
export { DebugPolicy } from "./core/policy.js";
export type { DebugResult, DebugStatus, State, SessionIdentity, SessionSnapshot } from "./core/types.js";

export default function dapExtension(pi: ExtensionAPI): void {
  createDapExtension()(pi);
}
