# Changelog

## 0.5.1 (2026-12-30)

- Fix adapter startup cleanup and residue handling when adapter processes survive SIGTERM or handshake failures.
- Track in-flight Node child sessions, drain them on cleanup, validate launch/attach results and isolate child initialized events.
- Propagate cancellation through launch, attach, JDT LS startup, control waits and DAP requests; serialize terminate, dispose and automatic cleanup with one cleanup barrier.
- Fix external attach cleanup semantics, external detach acknowledgement identity binding and stale authorization confirmations.
- Keep multi-target session, target and thread states consistent on stop, continue, exit and connection close.
- Correct step command mapping and blocked-write timeout/cancellation handling in the DAP client.
- Harden LSP header parsing, response validation, ID matching and frame buffer handling.
- Add regression tests and record the macOS arm64 acceptance run in `docs/acceptance.md`.

## 0.5.0 (2026-12-02)

- Add user-level `enabled` boolean to `dap.json`. When `true`, each real session start requests the
  `debug` tool from the host policy bridge without `/dap on`; host eligibility, scope, trust and
  attach/evaluate authorization are unchanged, and no adapter starts during activation.
- Reconcile v1 messages carry an optional monotonic `sessionSerial`; the bridge rejects stale or
  future serials and binds a host-first message on the matching session start. Legacy hosts without
  the field keep the old handshake, and the new host accepts legacy replies without the field.
- Defer `DebugService` creation to the first real tool call; automatic activation no longer creates a
  service without a live extension context.
- Single-flight launch/attach, cleanup barrier and `/dap off` residue retry.

## 0.4.2

- Linux x64 verified on a native Ubuntu 24.04 host: full suite 88 passed + 2 skipped.
- Java launch/JDWP attach/faults, Go/Delve, Rust/lldb-dap, Python/debugpy, and Node/js-debug all pass on Linux x64.
- Pass `startupTimeoutMs` through to JDT LS startup so slow hosts and large Gradle workspaces can exceed the 45 s default.
- Wait up to 250 ms for the initial stop after launch/attach, so stop-on-entry cards report `stopped` instead of racing to `running`.
- Real tmux PTY evidence for stopped launch/attach cards, `/dap on/off`, `/reload`, restricted role, `/new`, `/compact`, and exit cleanup.
- JDT LS starts with Gradle/Maven importers disabled; launch uses explicit classPaths/sourcePaths and no longer blocks on importer downloads.

## 0.4.1

- Linux aarch64 Java launch/attach verified with JDK 25 + JDT LS + java-debug.
- Fix root thread cache repopulation so PID attach still works after stop cache invalidation.

- Fix stale thread cache after stop, so `continue` after `pause` no longer returns `E_THREAD_STATE`.
- `output` waits briefly for the first non-telemetry event when the ring is empty; PTY output card now non-empty.

## 0.4.0

- Java JDWP attach through JDT LS + java-debug; external target survives detach.
- Java launch verified with Maven (`target/classes`) and Gradle (`build/classes/java/main`) fixtures.
- Java attach profiles accept `sourcePaths` for frame source lookup.

## 0.3.0

- P1: Java launch through JDT LS + java-debug with isolated data dir and owned JDT LS process.
- Java profiles: `mainClass`, `classPaths`, `modulePaths`, `sourcePaths`.
- Java launch verified on macOS arm64 with plain `javac`, Maven and Gradle fixtures.
- Java JDWP attach through JDT LS + java-debug; external target survives detach.

## 0.2.0

- P1: Go and Rust PID attach with target identity + preauthorization; verified on macOS arm64 and Linux aarch64.
- P1: Node inspect-endpoint attach with listener identity; verified on macOS arm64 and Linux aarch64, including direct worker/fork inspector endpoints.
- P1: parent auto-attach multi-target child registry for forked workers (threads, stack, scopes, variables routed per child).
- PID attach profiles (`pid`) and adapter-specific attach arguments.
- Debug-build requirement documented for Go (`-gcflags=all=-N -l`).

## 0.1.0

- Initial P0 implementation: DAP framing/client, session lifecycle, breakpoints, execution control, threads/stack/scopes/variables, bounded evaluate/output, cleanup and authorization.
- Adapters: Python (debugpy), Go (Delve), Rust (lldb-dap), Node (vscode-js-debug).
- Host policy bridge via `pi.events`; `/dap on|off|status`.
- Optional `@jackice/pi-ui` DebugView rendering with plain-text fallback.
- Acceptance evidence and ADRs for the JS internal child session and Python controlled attach.
