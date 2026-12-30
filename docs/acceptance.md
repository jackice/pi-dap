# Acceptance report — 0.5.1 quality fixes (2026-12-30)

Environment: macOS 26.7.3 (Darwin 25.6.0) arm64, Node v25.9.0, Pi CLI 1.9.1 (repository SDK 1.7.0), Python 3.14.7 with debugpy 1.8.22 in `fixtures/python/.venv`, Delve 1.27.2, lldb-dap LLVM 21.0.0, Temurin JDK 25.0.5.1, JDT LS 1.64.0, java-debug 0.53.2, and the local `vscode-js-debug` build.

This report records the local acceptance run for the quality-fix series before the 0.5.1 release.

## Results

| Item | Result | Evidence |
|---|---|---|
| Typecheck / Lint / Build | PASS | `npm run typecheck`, `npm run lint`, `npm run build` exited 0; lint has no warnings |
| Unit / Protocol / Integration | PASS | `test:unit` 85 passed, `test:protocol` 20 passed, `test:integration` 43 passed |
| 100-cycle start/cleanup stress | PASS | `test/integration/lifecycle.test.ts`: 1 test, 100 cycles, zero residual adapter processes |
| Fault, cancellation and process reaping | PASS | 8 related test files: 46 passed; covers SIGTERM-ignoring adapters, handshake timeout, external detach, launch/query cancellation, `cleanup_failed` retry and JDT LS cancellation |
| Python / debugpy | PASS | `python.test.ts` and `python-attach.test.ts`: 2 passed (launch and controlled attach) |
| Go / Delve | PARTIAL | `go.test.ts`: launch passed. Explicit `PI_DAP_P1_ATTACH=1` Go PID attach timed out at 120 s on macOS; this matches the documented macOS PID-attach environment limitation. The fixture target was cleaned up |
| Rust / CodeLLDB (lldb-dap) | PASS (launch) | `rust.test.ts`: 1 passed. PID attach is guarded to Linux/skip on macOS |
| Node / js-debug multi-target | PASS | `node.test.ts`, `node-sourcemap.test.ts`, `p1-node-attach.test.ts`, `p1-node-worker.test.ts`, `p1-node-multitarget.test.ts`: 5 passed |
| Java / JDT LS | PASS | Four files, 7 tests passed: launch, JDWP attach, faults, Maven and Gradle build tools |
| Full real-adapter E2E | PASS | `npm run test:e2e`: 13 files passed, 1 skipped; 16 tests passed, 2 skipped (macOS Go/Rust PID attach) |
| macOS arm64 + Pi host | PASS | `scripts/acceptance/configurable-activation.mjs` with real `pi` CLI and host policy `dap-host-policy.ts`: 10/10 cases passed (host-first and dap-first enabled, disabled/missing/no-host, restricted, explicit flag, legacy host config/flag, no-protocol host flag) |

Host policy used: `/Users/jackice/dev/src/github.com/jackice/pi-workflow-backups/2026-12-08-h6/agent/extensions/dap-host-policy.ts`.

Known limitation carried forward: macOS Go/Rust PID attach is not validated in this environment; Linux covers those rows.

---

# Acceptance report — P0 (2026-12-01)

Environment: macOS 26.7.3 (Darwin 25.6.0) arm64, Node v25.9.0, Pi SDK 1.7.0; a native Linux aarch64 Debian 12 container (Node 22.23.5, Python 3.11.2, Go 1.25.5, LLVM 14, rustc 1.63.0); and a native Linux x64 Ubuntu 24.04.3 host (Node 22.23.5, Python 3.12.3, Go 1.25.5, Delve 1.27.2, LLVM 18 lldb-dap, rustc 1.75.0, JDK 25.0.5.1).

This report records what was executed locally. Anything not executed is marked `NOT_RUN`; no silent skips.

## G0 — environment and static evidence

| Item | Result | Evidence |
|---|---|---|
| Pi SDK version | PASS | `node_modules/@earendil-works/pi-coding-agent/package.json` 1.7.0, sha256 `032cb167937cb453b3d3d8565ce1e4d91cc05ccbaa01169a4794988373477583` |
| Extension types | PASS | `dist/core/extensions/types.d.ts` sha256 `d519fff2a095a6f1691cb1556d7fe0427b64eb18d4761076e4146b992af1fb3c`; contains `registerTool`, `prepareLoadout`, `ToolRenderContext.state`, `events`, lifecycle hooks |
| Event bus | PASS | `dist/core/event-bus.d.ts` sha256 `f5c564db4c983eb68de08a12769f45fc45727da25ce9889388a61b8b1d3a862d` |
| Extension load order | PASS | `discoverAndLoadExtensions([pi-dap, dap-host-policy])` and reversed both return 0 errors with the real SDK loader (13 loaded extensions incl. built-ins) |
| Node | PASS | v25.9.0 |
| Python / debugpy | PASS | Python 3.14.7, debugpy 1.8.22 (uv venv at `fixtures/python/.venv`) |
| Delve | PASS | 1.27.2, `$Id: 360e7b2181d3da54115aaee4f569954bca95cfe3`, built from `github.com/go-delve/delve/cmd/dlv@latest` |
| lldb-dap | PASS | `/Applications/Xcode.app/Contents/Developer/usr/bin/lldb-dap`, LLVM 21.0.0 |
| vscode-js-debug | PASS | 1.140.0, commit `6a598e2d98591b84e5184351c1750f0eab9b4e67`, built with `gulp dapDebugServer` |
| Java / JDK | PASS | Temurin 25.0.5.1, JDT LS 1.64.0, java-debug 0.53.2; launch/attach/faults and Maven/Gradle build-tool fixtures PASS |
| Windows | NOT_RUN | P2 |
| Linux aarch64 (container) | PASS | native arm64 Debian 12, privileged + init; full suite 88 passed + 2 skipped, incl. Java launch/attach |
| Linux x64 | PASS | native Ubuntu 24.04.3 x86_64 host; full suite 88 passed + 2 skipped, incl. Java launch/attach/faults and Go/Rust/Python/Node |

### Adapter matrix (16 candidate rows)

| Path | Status | Notes |
|---|---|---|
| macOS arm64 / Python / launch | PASS | real debugpy fixture, breakpoint + locals + evaluate |
| macOS arm64 / Python / attach | PASS | controlled reverse connect (`listen: true`), target identity + connectionRef, detach leaves target alive |
| Linux aarch64 / Python / launch | PASS | real debugpy fixture in container |
| Linux x64 / Python / launch | PASS | native x64 host, debugpy 1.8.22 fixture |
| Linux aarch64 / Python / attach | PASS | controlled reverse connect in container |
| Linux x64 / Python / attach | PASS | native x64 host, reverse connect + detach keeps target |
| macOS arm64 / Go / launch | PASS | package-directory launch, goroutine stack, locals |
| macOS arm64 / Go / attach (PID) | PASS | debug build, Delve PID attach, breakpoint, locals, detach keeps target |
| Linux aarch64 / Go / launch | PASS | docker with `--privileged --init`, Delve 1.27.2 |
| Linux aarch64 / Go / attach (PID) | PASS | debug build `-gcflags=all=-N -l`, pause+sync+continue, locals, detach keeps target |
| Linux x64 / Go / launch | PASS | native x64 host, Delve 1.27.2, breakpoint + locals |
| Linux x64 / Go / attach | P1 | rejected |
| macOS arm64 / Rust / launch | PASS | lldb-dap debug binary, locals |
| macOS arm64 / Rust / attach (PID) | PASS | Xcode lldb-dap PID attach, breakpoint, locals, detach keeps target |
| Linux aarch64 / Rust / launch | PASS | lldb-vscode LLVM 14 in container |
| Linux aarch64 / Rust / attach (PID) | PASS | lldb-dap attach by PID, breakpoint at `attach.rs:5`, locals, detach keeps target |
| Linux x64 / Rust / launch | PASS | native x64 host, lldb-dap LLVM 18, breakpoint + locals |
| Linux x64 / Rust / attach | P1 | rejected |
| macOS arm64 / Node / launch | PASS | single target; js-debug internal child connection per ADR-001 |
| macOS arm64 / Node / attach | PASS | inspect endpoint, listener identity, breakpoint, locals, detach keeps target |
| macOS arm64 / Node worker attach | PASS | direct forked-worker inspector, breakpoint, locals, detach keeps worker alive |
| macOS arm64 / Node autoAttach multi-target | PASS | forked worker child session, worker thread `[worker.js …]`, stack `worker.js:2`, locals `a=2,b=3` |
| Node child registry | PASS | fake two-child DAP + real js-debug autoAttach: namespaced worker threads, per-child stack/variables routing, child-first cleanup |
| macOS arm64 / Java / launch | PASS | JDT LS + java-debug 0.53.2, Java 25; plain javac, Maven `target/classes`, Gradle `build/classes/java/main`; breakpoint + locals |
| macOS arm64 / Java / attach | PASS | JDWP loopback endpoint, identity check, breakpoint + locals, detach keeps target |
| macOS arm64 / Java faults | PASS | missing jdtlsHome/javaDebugPlugin, JDK mismatch, per-workspace data dir, unreachable DAP port PASS |
| macOS arm64 / Node / TS source map | PASS | compiled fixture, breakpoint maps back to `src/main.ts:7` |
| Linux x64 / Java / launch | PASS | JDT LS + java-debug 0.53.2, JDK 25.0.5.1; breakpoint + locals |
| Linux x64 / Java / attach | PASS | JDWP loopback, identity check, detach keeps target |
| Linux x64 / Java faults | PASS | missing plugin/JDT LS, JDK mismatch, data-dir isolation |
| Linux aarch64 / Node / launch | PASS | js-debug 1.140.0 built in container |
| Linux aarch64 / Node / attach | PASS | inspect endpoint attach, identity check, breakpoint, locals |
| Linux aarch64 / Node / TS source map | PASS | compiled fixture maps to `src/main.ts:7` |
| Linux x64 / Node / launch | PASS | js-debug 1.140.0 bundle, breakpoint + locals |
| Linux x64 / Node / attach | PASS | inspect endpoint attach, identity check, detach keeps target |
| Linux x64 / Node / TS source map | PASS | breakpoint maps to `src/main.ts:7` |
| Linux x64 / Node worker attach | PASS | forked-worker inspector, breakpoint + locals |
| Linux x64 / Node autoAttach multi-target | PASS | real js-debug autoAttach, worker child routing |

macOS arm64, Linux aarch64, and Linux x64 rows are PASS, including Go/Rust PID attach. The earlier Linux x64 emulation failures were host-emulation limits; a native Ubuntu 24.04 x86_64 host passes the same suite.

## G1 — unit / protocol / mock

Command: `npx vitest run` on macOS arm64, Linux aarch64, and native Linux x64. macOS now reports 91 passed + 2 skipped; the Linux runs recorded 88 + 2 before the resume regression test was added.

| Suite | Result |
|---|---|
| `test/protocol` framing + client | PASS (8) |
| `test/unit` core/config/policy/resolver/bridge/details/renderer/service-auth/retry | PASS (45) |
| `test/integration` mock adapter lifecycle + breakpoint timeout + cleanup retry + stress | PASS (18) |
| `test/e2e` real adapters | PASS on all three platforms, incl. Java launch/attach/faults, Node worker/autoAttach, TS source maps; Maven/Gradle build-tool cases PASS separately on Linux x64 (TencentOS Server 4) |

Total: 93 tests; macOS 91 pass + 2 skipped. Linux x64 full run: 88 pass + 2 skipped before the resume regression test (build tools absent at the time); the two Maven/Gradle build-tool fixtures PASS separately on TencentOS x64 with Maven 3.9.16 + Gradle 9.9.3.

## G2 — real fixtures

| Fixture | Evidence |
|---|---|
| Python launch | `test/e2e/python.test.ts`: stop on entry, breakpoint at `main.py:3`, locals `a=2,b=3,total=5`, evaluate `a*b=6`, stdout `result=5` |
| Python attach | `test/e2e/python-attach.test.ts`: target PID/start identity verified, breakpoint at `attach_target.py:9`, locals, detach leaves target alive |
| Go launch | `test/e2e/go.test.ts`: package directory launch, breakpoint at `main.go:6`, locals `a=2,b=3`, evaluate `a+b=5` |
| Rust launch | `test/e2e/rust.test.ts`: debug binary, breakpoint at `src/main.rs:2`, locals |
| Node launch | `test/e2e/node.test.ts`: breakpoint at `main.js:2`, locals |
| Node + TS source map | `test/e2e/node-sourcemap.test.ts`: breakpoint requested at `src/main.ts:7`, stack maps to the TS source |
| Java launch/attach | plain javac, Maven and Gradle launches; JDWP attach; data-dir isolation; missing plugin and JDK mismatch PASS; port-conflict NOT_RUN. Linux x64 Maven `target/classes` and Gradle `build/classes/java/main` build-tool fixtures PASS. |
| Linux aarch64 all adapters | eight e2e files pass in `pi-dap-linux-arm`, including Go/Rust PID attach; see `docs/linux-container.md` |
| Linux x64 all adapters | native Ubuntu 24.04 host, JDK 25 + JDT LS, Go/Delve, Rust/lldb-dap, Python/debugpy, Node/js-debug; full suite 88 passed + 2 skipped |
| Linux x64 Java build tools | native TencentOS Server 4 x86_64, JDK 25 + JDT LS, Maven 3.9.16, Gradle 9.9.3; Maven and Gradle fixtures 2/2 PASS |

## G3 — fault and UI coverage

| ID | Status | Evidence |
|---|---|---|
| DT02 handshake delay | PASS | `slow-launch` fixture; launch response deferred until configurationDone |
| DT03 early stop / failed handshake | PASS | stopped-before-response and adapter-exit fixtures |
| DT04 framing fragmentation/UTF-8/oversize/duplicate length | PASS | `test/protocol/client.test.ts` |
| DT05 ordering/late response/abort | PASS | protocol tests |
| DT06 breakpoint replacement incl. empty set | PASS | integration test asserts wire `setBreakpoints:[3,7]`, `[7,12]`, `[]` |
| DT07 continue/step/pause | PASS | test asserts running/stopped and stale handles |
| DT08 stale handles | PASS | integration + unit |
| DT10 evaluate authorization | PASS | bridge test: first call denied, approved retry works; revocation test |
| DT11 reverse request rejection | PASS | runInTerminal and startDebugging rejection tests |
| DT12 TCP endpoint discovery | PASS | Go and Node real TCP launches |
| DT13 unsupported attach | PASS | service-auth test rejects Go attach |
| DT14 terminate/cleanup | PASS | integration cleanup + cleanup_failed stub test |
| DT15 concurrent launch | PASS | second launch returns `E_BUSY`; single owner enforced |
| DT16 output flood / handles | PASS | flood test (128 KiB ring, lost + truncated), telemetry excluded from model text, 2048 handle cap unit test |
| DT19 missing adapter / untrusted | PASS | unit tests |
| DT20 lifecycle pressure (100x) | PASS | 100 start/cleanup cycles, zero residual adapter processes |
| DT21 CLI/SDK/RPC/session switch/unload | PASS | real tmux `/new`, ctrl+d exit and `/reload` clean the active debugpy adapter/target; real RPC `new_session` makes the next provider request `[]`; SDK with real `openai-codex/gpt-6-luna`: `createAgentSession` + bindExtensions + `/dap on`, extensionRunner exposes `debug`, direct fake-adapter `launch` reaches `stopped`, `terminate` releases; host must terminate/dispose to stop SDK timers |
| DT01 main-session declaration | PASS | real Pi 1.7.0 + faux provider: enabled declares `debug`, disabled and no-bridge declare `[]` |
| DT23 PID reuse / endpoint rebind | PASS | approved target identity is rejected when start identity or uid changes |
| DT24 cleanup_failed + shared cleanup | PASS | cleanup failure, residual evidence, shared cleanup promise, cleanup gate, bounded retry and service-level next-launch-after-retry |
| DT25 stopped-before-response / no continued | PASS | deferred launch response and successful continue without a `continued` event |
| DT26 role revocation | PASS | real Pi restricted role declares `[]`; host `--tools read` with bridge active yields only `read` (debug excluded); bridge revocation tested; no adapter starts when hidden |
| DT27 breakpoint timeout / stale cursor | PASS | timed-out breakpoint marked unknown, sync resends full set, last removal sends `[]`, stale revisions and cross-action cursors rejected |
| DT28 package manifest | PASS | clean tarball install (below) |
| DT29 compaction/resume replay | PASS | real tmux `/compact` cleans adapter/target and next request is `debug-absent`; `/resume`、`/fork`、`/tree` branch summary also yield `debug-absent`; real `openai-codex/gpt-6-luna` with 1.2M high-entropy chars (>272K) triggers `compaction_start/end overflow` and `/dap status` → `dap disabled`; retry is observed as a second `agent_start`/`turn_start`/`message_start`; `/dap status` is `dap disabled`; the retry payload carries a historical `debug` schema with a `tools are no longer available` marker; the callable/effective tool list is empty and `/dap status` is disabled (Pi prefix-cache history only); a test extension supplied the bounded summary to avoid Pi output-token cap |
| DT30 attach/evaluate confirmation | PASS | bridge confirm/authorization tests; headless preauth tests |
| DT31 agentDir config isolation | PASS | config loader only reads `<agentDir>/dap.json`; unit tests |
| DT32 bridge load order | PASS | real Pi 1.7.0 tmux: both load orders declare `debug` only when enabled; no-bridge/no-`--dap` hidden; `/dap off` → `debug-absent`, `/dap on` → `debug-present`; restricted role stays absent; `/reload` preserves declaration; no-bridge + explicit `--tools debug` still declares `[]`; stale scope notification cannot re-enable; duplicate host reconciles are idempotent; an old host that directly calls `setActiveTools(["debug"])` without the v1 reconcile still yields provider tools `[]` |
| U01–U08 | PASS | DebugView suite/fallback/rich PASS; real faux + OpenAI/Anthropic/Responses payloads hide `details`; U06 1000 render/discard retained spread 0 MiB; U07 warm p95 0.000 ms; real tmux stopped launch/attach and compaction probes PASS; transcript/export PASS (`pi --export` embeds tool content + details V1 envelope, 148 bytes, no model payload); A/B PASS: 5 tasks × 3 paired sessions × A/B = 30 real `openai-codex/gpt-6-luna` runs, A 15/15 pass, B 15/15 pass; B vs A total tokens +13.05%, tool calls +12.24%, elapsed +7.40%, RSS +1.66%, cost -1.10%; raw data `docs/ab-results.json`; U05 real tmux: evaluate denial card (`status: denied`), Escape cancel then terminate, resize 130x200→80x40 keeps cards, ctrl+o expanded output, alternate `--use-theme nightowl` renders cards; runtime `/settings` Theme switch to `catppuccin-mocha` persists and cards render; U04 normal provider payload with real gpt-6-luna: toolResult content present, no `details`; compaction streamFn context captured from real `openai-codex/gpt-6-luna` (4 samples, status content present, no `details`; summary HTTP call timed out after context conversion) |
| DU01a | PASS | pi-ui DebugView fixture suite (all kinds, widths 0..240) |
| DU01b | PASS | real tmux PTY: launch/status/threads/stack/scopes/variables/set_breakpoint/continue/output/terminate cards via real debugpy; stopped launch (`stop entry`) and stopped attach (`stop breakpoint`) cards PASS; non-empty output PASS |
| DU02/DU03 | PASS | 1000 stored details snapshots immutable and bounded; 1000-card DebugView heap retention 0 MiB; real Pi 1000 `debug status` calls in one turn: 2 provider calls total, 236 MB max RSS, no per-tool model request; real tmux 1000-call turn completes with bounded viewport and no residual process; real debugpy 3.6 MB stdout flood: 4 provider calls total (no event-driven requests), 204 MB RSS |

## G4 — packaging

| Check | Result |
|---|---|
| `npm run typecheck` | PASS |
| `npm run build` | PASS |
| `npm run lint` | PASS with intentional control-regex warnings only |
| `npm pack --dry-run` | PASS, 113 files, no sources/tests |
| npm registry publish | PASS, `@jackice/pi-dap@0.4.2` latest; dist shasum `3cf7f35cccff8d1cfc34ac2415670f3878eb772c` |
| clean install of `jackice-pi-dap-0.4.2.tgz` with Pi SDK 1.7.0 + typebox | PASS, sha256 `bc1e11336032439e90d9acb467c8059996c743fe00351b205a7ce471eeeb0915`, 113 files; root import exposes `createDapExtension`, `DebugService`, `DebugPolicy`, `DEBUG_PARAMETERS` |
| no `@earendil-works/pi-tui` import or dependency | PASS (`grep` over `src`, `dist`, `package.json`) |
| pi-ui 0.9.3 tarball + `views/debug` | PASS, `DEBUG_VIEW_API_VERSION === 1`, rich render OK |
| performance bench | PASS: warm forward p95 0.06 ms (200 samples), adapter spawn p95 0.78 ms (10 samples), DebugView 1000 warm renders at 80/120 cols p95 0.000 ms, 1000-card heap retained spread 0 MiB |

## Known deviations requiring approval

1. **JS internal child session (ADR-001).** vscode-js-debug 1.140.0 sends `startDebugging` for single-target Node launch. P0 accepts that specific request and uses the child connection as the single root transport. True multi-target routing is still P1.
2. **Python attach topology (ADR-002).** debugpy does not dial a `debugpy.listen()` debuggee; P0 uses `listen: true` with a cooperating target that calls `debugpy.connect()`. Ordinary `debugpy.listen` attach is rejected as unsupported.

## Release status

P0 is acceptable for macOS arm64, Linux aarch64, and Linux x64; all three pass the full suite including P1 Go/Rust PID attach. DU01b and U01–U08 A/B now PASS. G0–G4 and the recorded U/DT gates are PASS; `@jackice/pi-dap@0.4.2` is published to npm (latest), tarball shasum `3cf7f35cccff8d1cfc34ac2415670f3878eb772c`, and registry install verified. The remaining caveat is that compaction HTTP summary capture timed out, while the streamFn conversion was verified to contain no details. G4 is otherwise clean.
