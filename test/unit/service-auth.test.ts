import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterResolver } from "../../src/adapters/resolve.js";
import type { DapConfig, Preauthorization } from "../../src/config.js";
import { DebugPolicy } from "../../src/core/policy.js";
import { DebugService } from "../../src/core/service.js";
import { readProcessIdentity } from "../../src/platform/process.js";
import type { ProcessIdentityConfig } from "../../src/config.js";

async function root(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-auth-")));
  await writeFile(join(dir, "main.py"), "print(1)\n", "utf8");
  return dir;
}

function service(rootDir: string, config: DapConfig, trusted = true): DebugService {
  return new DebugService({
    owner: "auth",
    root: rootDir,
    agentDir: rootDir,
    trusted,
    config,
    resolver: new AdapterResolver({ env: process.env, pathDirs: [] }),
    policy: new DebugPolicy(),
  });
}

const identity: ProcessIdentityConfig = {
  uid: typeof process.getuid === "function" ? process.getuid() : 501,
  pid: process.pid,
  startIdentity: "not-the-real-start-identity",
};

function attachConfig(overrides: Partial<DapConfig> = {}): DapConfig {
  return {
    profiles: {
      target: {
        request: "attach",
        adapter: "python",
        host: "127.0.0.1",
        port: 5678,
        listen: true,
        targetIdentity: identity,
        connectionRef: "ref",
      },
    },
    ...overrides,
  };
}

describe("service authorization", () => {
  it("denies attach without interactive or preauthorized approval", async () => {
    const dir = await root();
    const result = await service(dir, attachConfig()).attach({ action: "attach", profile: "target" }, { mode: "preauthorized" });
    expect(result.status).toBe("denied");
    expect(result.code).toBe("E_AUTH_REQUIRED");
  });

  it("denies expired, mismatched and missing preauthorizations", async () => {
    const dir = await root();
    const base: Preauthorization = {
      action: "attach",
      workspaceRoot: dir,
      profile: "target",
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
      targetIdentity: identity,
      connectionRef: "ref",
    };
    const expired = await service(dir, attachConfig({ preauthorizations: [base] })).attach(
      { action: "attach", profile: "target" },
      { mode: "preauthorized" },
    );
    expect(expired.status).toBe("denied");
    const wrongProfile = await service(dir, attachConfig({ preauthorizations: [{ ...base, expiresAt: new Date(Date.now() + 60_000).toISOString(), profile: "other" }] })).attach(
      { action: "attach", profile: "target" },
      { mode: "preauthorized" },
    );
    expect(wrongProfile.status).toBe("denied");
    const wrongRef = await service(dir, attachConfig({ preauthorizations: [{ ...base, expiresAt: new Date(Date.now() + 60_000).toISOString(), connectionRef: "other" }] })).attach(
      { action: "attach", profile: "target" },
      { mode: "preauthorized" },
    );
    expect(wrongRef.status).toBe("denied");
  });

  it("rejects attach when the approved target identity changed", async () => {
    const dir = await root();
    const config = attachConfig({
      preauthorizations: [
        {
          action: "attach",
          workspaceRoot: dir,
          profile: "target",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          targetIdentity: identity,
          connectionRef: "ref",
        },
      ],
    });
    const result = await service(dir, config).attach({ action: "attach", profile: "target" }, { mode: "preauthorized" });
    expect(result.status).toBe("denied");
    expect(result.code).toBe("E_IDENTITY");
  });

  it("rejects PID reuse with a changed start identity or uid", async () => {
    const dir = await root();
    const actual = await readProcessIdentity(process.pid);
    expect(actual).toBeDefined();
    for (const candidate of [
      { ...actual!, startIdentity: `${actual!.startIdentity}-mutated` },
      { ...actual!, uid: actual!.uid + 1 },
    ]) {
      const config = attachConfig({
        profiles: {
          target: {
            request: "attach",
            adapter: "python",
            host: "127.0.0.1",
            port: 1,
            listen: true,
            targetIdentity: candidate,
            connectionRef: "ref",
          },
        },
        preauthorizations: [
          {
            action: "attach",
            workspaceRoot: dir,
            profile: "target",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            targetIdentity: candidate,
            connectionRef: "ref",
          },
        ],
      });
      const result = await service(dir, config).attach({ action: "attach", profile: "target" }, { mode: "preauthorized" });
      expect(result.status).toBe("denied");
      expect(result.code).toBe("E_IDENTITY");
    }
  });

  it("requires identity and preauthorization for Go PID attach", async () => {
    const dir = await root();
    const actual = await readProcessIdentity(process.pid);
    const profile = {
      request: "attach" as const,
      adapter: "go" as const,
      pid: process.pid,
      targetIdentity: actual!,
      connectionRef: "ref",
    };
    const noAuth = await service(dir, { profiles: { go: profile } }).attach(
      { action: "attach", profile: "go" },
      { mode: "preauthorized" },
    );
    expect(noAuth.status).toBe("denied");
    const preauth = {
      action: "attach" as const,
      workspaceRoot: dir,
      profile: "go",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      targetIdentity: { ...actual!, startIdentity: `${actual!.startIdentity}-x` },
      connectionRef: "ref",
    };
    const mismatch = await service(dir, { profiles: { go: { ...profile, targetIdentity: { ...actual!, startIdentity: `${actual!.startIdentity}-x` } } }, preauthorizations: [preauth] }).attach(
      { action: "attach", profile: "go" },
      { mode: "preauthorized" },
    );
    expect(mismatch.status).toBe("denied");
    expect(mismatch.code).toBe("E_IDENTITY");
    const pythonPid = await service(dir, {
      profiles: { py: { request: "attach", adapter: "python", pid: process.pid, targetIdentity: actual!, connectionRef: "r" } },
      preauthorizations: [{ ...preauth, profile: "py" }],
    }).attach({ action: "attach", profile: "py" }, { mode: "preauthorized" });
    expect(pythonPid.status).toBe("unsupported");
  });

  it("keeps the cleanup_failed gate until evidence is resolved", async () => {
    const dir = await root();
    const svc = service(dir, {});
    (svc as unknown as { residueValue: unknown }).residueValue = {
      sessionId: "s",
      adapter: "python",
      state: "cleanup_failed",
      result: { session: "released", adapter: "failed", target: "failed", residual: ["adapter still alive"] },
    };
    const blocked = await svc.launch({ action: "launch", adapter: "python", program: join(dir, "main.py") });
    expect(blocked.status).toBe("error");
    expect(blocked.code).toBe("E_CLEANUP_FAILED");
    const terminate = await svc.terminate();
    expect(terminate.status).toBe("error");
    expect(terminate.code).toBe("E_CLEANUP_FAILED");
    const stillBlocked = await svc.launch({ action: "launch", adapter: "python", program: join(dir, "main.py") });
    expect(stillBlocked.code).toBe("E_CLEANUP_FAILED");
  });

  it("blocks P1 attach adapters and non-loopback endpoints", async () => {
    const dir = await root();
    const go = attachConfig({
      profiles: { target: { request: "attach", adapter: "go", host: "127.0.0.1", port: 1, targetIdentity: identity, connectionRef: "r" } },
    });
    expect((await service(dir, go).attach({ action: "attach", profile: "target" }, { mode: "preauthorized" })).status).toBe("unsupported");
    const remote = attachConfig({
      profiles: { target: { request: "attach", adapter: "python", host: "10.0.0.2", port: 1, targetIdentity: identity, connectionRef: "r" } },
    });
    expect((await service(dir, remote).attach({ action: "attach", profile: "target" }, { mode: "preauthorized" })).status).toBe("denied");
  });

  it("rejects programs and cwd outside the workspace", async () => {
    const dir = await root();
    const outside = await realpath(await mkdtemp(join(tmpdir(), "pi-dap-outside-")));
    await writeFile(join(outside, "evil.py"), "print(1)\n", "utf8");
    const result = await service(dir, {}).launch({ action: "launch", adapter: "python", program: join(outside, "evil.py") });
    expect(result.status).toBe("denied");
    const cwd = await service(dir, {}).launch({ action: "launch", adapter: "python", program: join(dir, "main.py"), cwd: outside });
    expect(cwd.status).toBe("denied");
  });

  it("rejects untrusted workspaces and unknown adapters", async () => {
    const dir = await root();
    const untrusted = await service(dir, {}, false).launch({ action: "launch", adapter: "python", program: join(dir, "main.py") });
    expect(untrusted.status).toBe("denied");
    expect(untrusted.code).toBe("E_UNTRUSTED");
    const java = await service(dir, {}).launch({ action: "launch", adapter: "java", program: join(dir, "main.py") });
    expect(java.status).toBe("unavailable");
    expect(java.code).toBe("E_JDTLS");
    const unknown = await service(dir, {}).launch({ action: "launch", adapter: "unknown", program: join(dir, "main.py") });
    expect(unknown.status).toBe("unsupported");
  });
});
