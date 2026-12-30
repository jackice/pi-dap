import { describe, expect, it } from "vitest";
import { readProcessIdentity } from "../../src/platform/process.js";

describe("process identity", () => {
  it("reads the target uid from the process table instead of the current getuid", async () => {
    const getuid = process.getuid;
    if (typeof getuid !== "function") return;
    const actualUid = getuid.call(process);
    const fakeUid = actualUid === 4242 ? 4243 : 4242;
    const descriptor = Object.getOwnPropertyDescriptor(process, "getuid");
    Object.defineProperty(process, "getuid", { value: () => fakeUid, configurable: true, writable: true });
    try {
      const identity = await readProcessIdentity(process.pid);
      expect(identity).toBeDefined();
      expect(identity?.uid).toBe(actualUid);
      expect(identity?.uid).not.toBe(fakeUid);
    } finally {
      if (descriptor === undefined) {
        delete (process as { getuid?: () => number }).getuid;
      } else {
        Object.defineProperty(process, "getuid", descriptor);
      }
    }
  });
});
