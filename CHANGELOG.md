# Changelog

## 0.1.0

- Initial P0 implementation: DAP framing/client, session lifecycle, breakpoints, execution control, threads/stack/scopes/variables, bounded evaluate/output, cleanup and authorization.
- Adapters: Python (debugpy), Go (Delve), Rust (lldb-dap), Node (vscode-js-debug).
- Host policy bridge via `pi.events`; `/dap on|off|status`.
- Optional `@jackice/pi-ui` DebugView rendering with plain-text fallback.
- Acceptance evidence and ADRs for the JS internal child session and Python controlled attach.
