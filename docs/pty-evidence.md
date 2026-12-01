# Real Pi TUI PTY evidence (DU01b, partial)

A real `pi` 1.7.0 TUI was run inside `tmux` (120×50 PTY) with the host policy, pi-dap, and a scripted faux provider that drives real `debug` tool calls against the Python debugpy fixture. This exercises the real TUI renderer and the optional pi-ui DebugView.

## Setup

- `fixtures/python/.venv` adapter configured in `/tmp/pi-dap-tui-agent/dap.json`.
- `@jackice/pi-ui` linked into `node_modules/@jackice/pi-ui` so `views/debug` is resolved.
- Provider: `test/pi/fake-tui-provider.mjs`; sequence: launch → status → threads → pause/stack → scopes → variables → set_breakpoint → continue → status → output → terminate.
- Prompt: `run debug session`.

## Observed cards

```text
● debug stack_trace
╭─ debug stack_trace ───────────────────────────── ✓ · stack_trace · 1ms ╮
│ isabs / _settrace / connect / debug / wrapper / start_debugging …
╰──────────────────────────────────────────────────────────────────────╯

● debug scopes
╭─ debug scopes ───────────────────────────────── ✓ · scopes · 1ms ╮
│ Locals
│ Globals
╰────────────────────────────────────────────────────────────────╯

● debug variables
╭─ debug variables ────────────────────────────── ✓ · variables · 1ms ╮
│ s: str = '/opt/homebrew/.../threading.py…
╰───────────────────────────────────────────────────────────────────╯

● debug set_breakpoint · fixtures/python/main.py:3
╭─ debug set_breakpoint ──────────────────────── ✓ · set_breakpoint · 1ms ╮
│ ● /…/fixtures/python/main.py:3
╰──────────────────────────────────────────────────────────────────────╯

● debug continue
╭─ debug continue ─────────────────────────────── ✓ · continue · 1ms ╮
│ continue → running
╰──────────────────────────────────────────────────────────────────╯

● debug terminate
╭─ debug terminate ───────────────────────────── ✓ · terminate · 10ms ╮
│ session terminated
╰──────────────────────────────────────────────────────────────────╯
```

Also observed: `debug launch` (✓, `program main.py`, `adapter python`, `state running`), `debug status`, `debug threads`, and an empty `debug output` card after continue (the fixture had not flushed its final print before the output call).

## Limits

- Not yet captured in PTY: stopped-state launch card, attach card, non-empty output card.
- The exit code and raw tmux transcript are intentionally not committed; the commands above reproduce them.
