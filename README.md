# @jackice/pi-dap

Runtime debugging for Pi via the Debug Adapter Protocol (DAP): launch or attach to a real process, set source breakpoints, step, inspect threads/stack/scopes/variables, evaluate approved expressions, read bounded output, and terminate safely.

P0 scope: Python (debugpy), Go (Delve), Rust (lldb-dap), Node/JavaScript (vscode-js-debug). P1 adds Go/Rust PID attach, Node inspect-endpoint attach, and Java launch/attach through JDT LS + java-debug. Java launch is verified with plain javac, Maven and Gradle fixtures on macOS arm64; multi-target debugging remains pending. macOS arm64 and Linux are the supported platforms; Windows is not yet supported.

## Install

```bash
pi install npm:@jackice/pi-dap@latest
```

The extension registers a single `debug` tool that is inactive by default. A host policy bridge must be installed and must enable the tool for the current main session. Without the bridge, the tool stays undeclared and direct calls are denied.

Enable it once in `~/.pi/agent/dap.json`:

```json
{ "enabled": true }
```

Every real `session_start` then requests the tool from the host; no `/dap on` is needed. The host still controls eligibility and active tools, and no adapter starts until the first real `launch`/`attach`. `/dap off` suppresses automatic activation for the rest of that session; a host denial or revocation is only cleared by an explicit `/dap on`.

The optional rich UI uses `@jackice/pi-ui` (`views/debug` subpath). Without it, results fall back to plain text.

## Host policy bridge

`pi-dap` never calls `setActiveTools()`. The host owns the tool list and must implement the `pi.events` channels from the design:

- `pi-dap:policy:v1:reconcile` (host → pi-dap)
- `pi-dap:policy:v1:changed` (pi-dap → host)
- `pi-dap:policy:v1:check` (pi-dap → host)

A minimal host extension is shown in [`docs/configuration.md`](docs/configuration.md). The reference host lives in the `dotfiles` repository at `pi/.pi/agent/extensions/dap-host-policy.ts`.

## Acceptance

```bash
HOST=/abs/dap-host-policy.ts node scripts/acceptance/configurable-activation.mjs
HOST=/abs/dap-host-policy.ts PI_DAP_BASELINE_DIST=/abs/baseline/dist/index.js \
  PI_DAP_BASELINE_HOST=/abs/baseline-host.ts node scripts/acceptance/activation-perf.mjs
```

Evidence, contract matrix and performance samples live in
[`docs/acceptance/configurable-activation/`](docs/acceptance/configurable-activation/).

## Usage

```text
/dap on          # request debugging for this session (host decides)
/dap off         # revoke and clean up
/dap status
debug action=launch adapter=python program=tests/fixture.py breakpoints=[{file:"tests/fixture.py",line:12}]
debug action=stack_trace thread=1
debug action=terminate
```

Actions: `launch`, `attach`, `set_breakpoint`, `remove_breakpoint`, `sync_breakpoints`, `continue`, `pause`, `step_in`, `step_over`, `step_out`, `threads`, `stack_trace`, `scopes`, `variables`, `evaluate`, `output`, `status`, `terminate`.

Foreign fields are rejected by the schema. Handles for frames/scopes/variables are opaque and become stale after continue/step, invalidated events, or session changes.

## Configuration

User-level `<agentDir>/dap.json` only. The project-level file is not read. Adapters are discovered in this order: explicit user command, `PATH`, Mason. Adapter binaries are never downloaded.

See [`docs/configuration.md`](docs/configuration.md) for profiles, path mappings, preauthorizations, and UI settings.

## Security model

- Launch only targets files inside the trusted workspace; argv is never shell-interpreted.
- Attach requires an approved profile plus a one-time interactive approval or an exact, unexpired preauthorization.
- Python attach in P0 uses the controlled reverse-connect model: the adapter listens on a fixed loopback port and the cooperating target connects to it.
- External targets are never signalled. Owned adapter process groups are terminated with TERM then KILL, and cleanup failures surface as `cleanup_failed` with residual evidence.
- `evaluate` is disabled until the user approves it for the current session generation.
- This extension does not sandbox the target: debugged code runs with your OS permissions.

## Docs

- [`docs/configuration.md`](docs/configuration.md)
- [`docs/troubleshooting.md`](docs/troubleshooting.md)
- [`docs/acceptance.md`](docs/acceptance.md)
- [`docs/adr-001-js-debug-child-session.md`](docs/adr-001-js-debug-child-session.md)
- [`docs/adr-002-python-controlled-attach.md`](docs/adr-002-python-controlled-attach.md)

## Development

```bash
npm ci
npm run typecheck
npm run lint
npm run test:unit
npm run test:protocol
npm run test:integration
npm run test:e2e
npm run build
npm pack --dry-run
```

The e2e suites require local debuggers:

| Language | Requirement |
|---|---|
| Python | `fixtures/python/.venv` with `debugpy` (uv) |
| Go | `.tools/bin/dlv` (or `dlv` on PATH) and the Go toolchain |
| Rust | Xcode `lldb-dap` and a built `fixtures/rust/target/debug/pidap-fixture` |
| Node | vscode-js-debug built at `.tools/vscode-js-debug/dist/src/dapDebugServer.js` |

Missing toolchains produce NOT_RUN in the acceptance report rather than silent skips.

Go/Rust PID attach requires the target to be built with debug info (`go build -gcflags=all=-N -l`); optimized Go binaries inline the function body and make line breakpoints unplaceable.
