import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadUserConfig, parseConfig } from "../../src/config.js";

const temporary: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-dap-config-"));
  temporary.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("parseConfig enabled", () => {
  it("accepts a literal boolean enabled", () => {
    expect(parseConfig({ enabled: true }).config.enabled).toBe(true);
    expect(parseConfig({ enabled: false }).config.enabled).toBe(false);
  });

  it("ignores an invalid enabled value and keeps other fields", () => {
    const { config, diagnostics } = parseConfig({ enabled: "true", ui: "text" });
    expect(config.enabled).toBeUndefined();
    expect(config.ui).toBe("text");
    expect(diagnostics).toEqual(["enabled must be a boolean"]);
  });

  it("does not enable from a non-object root", () => {
    const { config, diagnostics } = parseConfig([]);
    expect(config.enabled).toBeUndefined();
    expect(diagnostics[0]).toContain("root must be an object");
  });
});

describe("loadUserConfig enabled", () => {
  it("reads enabled from the effective agent directory", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "dap.json"), JSON.stringify({ enabled: true }));
    const loaded = await loadUserConfig(dir);
    expect(loaded.config.enabled).toBe(true);
    expect(loaded.diagnostics).toEqual([]);
  });

  it("does not enable from invalid JSON", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "dap.json"), "{");
    const loaded = await loadUserConfig(dir);
    expect(loaded.config.enabled).toBeUndefined();
    expect(loaded.diagnostics[0]?.message).toContain("not valid JSON");
  });
});
