# Changelog

## 0.2.0

- P1: Go and Rust PID attach with target identity + preauthorization; verified on macOS arm64 and Linux aarch64.
- P1: Node inspect-endpoint attach with listener identity; verified on macOS arm64 and Linux aarch64.
- PID attach profiles (`pid`) and adapter-specific attach arguments.
- Debug-build requirement documented for Go (`-gcflags=all=-N -l`).

## 0.1.0

- Initial P0 implementation: DAP framing/client, session lifecycle, breakpoints, execution control, threads/stack/scopes/variables, bounded evaluate/output, cleanup and authorization.
- Adapters: Python (debugpy), Go (Delve), Rust (lldb-dap), Node (vscode-js-debug).
- Host policy bridge via `pi.events`; `/dap on|off|status`.
- Optional `@jackice/pi-ui` DebugView rendering with plain-text fallback.
- Acceptance evidence and ADRs for the JS internal child session and Python controlled attach.
