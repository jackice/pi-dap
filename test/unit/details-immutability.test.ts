import { describe, expect, it } from "vitest";
import { buildDetails } from "../../src/core/result-details.js";

describe("history snapshot immutability", () => {
  it("copies records so later runtime mutations cannot change a rendered card", () => {
    const data = [
      { name: "a", value: "1", hasChildren: false },
      { name: "b", value: "2", hasChildren: false },
    ];
    const details = buildDetails("variables", { status: "ok", state: "stopped", data }, undefined, "auto");
    expect(details).toBeDefined();
    data[0]!.value = "mutated";
    data.push({ name: "late", value: "3", hasChildren: false });
    const snapshot = details!.snapshot;
    if (snapshot.kind !== "variables") throw new Error("expected variables");
    expect(snapshot.variables).toHaveLength(2);
    expect(snapshot.variables[0]?.valuePreview).toBe("1");
    const serialized = JSON.stringify(details);
    expect(serialized).not.toContain("mutated");
    expect(serialized).not.toContain("late");
  });

  it("keeps 1000 stored card snapshots bounded and independent", () => {
    const cards = Array.from({ length: 1000 }, (_, index) =>
      buildDetails(
        "variables",
        { status: "ok", state: "stopped", data: [{ name: `v${index}`, value: String(index), hasChildren: false }] },
        undefined,
        "auto",
      ),
    );
    expect(cards.every((card) => card !== undefined)).toBe(true);
    const first = cards[0]!;
    const last = cards[999]!;
    expect(JSON.stringify(first)).not.toContain("v999");
    expect(JSON.stringify(last)).toContain("v999");
    expect(Buffer.byteLength(JSON.stringify(first), "utf8")).toBeLessThan(12 * 1024);
  });
});
