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

Also observed on a 130×200 PTY, all eleven cards fit on one screen:

- `debug launch` ✓ (`program main.py`, `adapter python`, `state running`)
- `debug status`, `debug threads`
- `debug pause` ✓ → `pause → stopped`
- `debug stack_trace` ✓ (debugpy runtime frames)
- `debug scopes` ✓ (`Locals`, `Globals`)
- `debug variables` ✓ (real value preview)
- `debug set_breakpoint` ✓ (`main.py:3`)
- `debug continue`, `debug status`, `debug terminate`
- `debug output` ✓ non-empty: `[stdout] started` (output TUI scenario, 5ms).

## Stopped launch card

`test/pi/fake-tui-stopped-provider.mjs` launches Python with no initial breakpoint, so debugpy stops on entry:

```bash
tmux -L pi-dap-tui new-session -d -s tui -x 130 -y 200 \
  "cd $PWD && PI_CODING_AGENT_DIR=/tmp/pi-dap-tui-agent \
   PI_DAP_TUI_PROGRAM=$PWD/fixtures/python/main.py \
   pi --no-extensions -e test/pi/fake-tui-stopped-provider.mjs \
     -e ../dotfiles/pi/.pi/agent/extensions/dap-host-policy.ts \
     -e dist/index.js --provider faux --model faux-1 --approve \
     --no-builtin-tools --dap"
tmux -L pi-dap-tui send-keys -t tui "run debug session" Enter
```

Observed launch card:

```text
● debug launch · python
╭─ debug launch ───────────────────────────────── ✓ · launch · 354ms ╮
│ program main.py
│ adapter python
│ state stopped
│ stop entry
╰──────────────────────────────────────────────────────────────────────╯
```

`DebugSession` now waits up to 250 ms after the launch response for the
initial stop, so a `stopOnEntry` adapter reports `stopped` in the launch card
instead of racing to `running`.

## Stopped attach card

The attach run uses `fixtures/python/attach_target.py`. Start the target,
record its PID/start identity, write a `listen: true` profile plus a matching
preauthorization into `/tmp/pi-dap-tui-agent/dap.json`, then attach with a
breakpoint at `attach_target.py:9`:

```jsonc
"profiles": {
  "py-attach": {
    "request": "attach", "adapter": "python",
    "host": "127.0.0.1", "port": 54449, "listen": true,
    "connectionRef": "tui-attach",
    "targetIdentity": { "uid": 501, "pid": 58548, "startIdentity": "…" }
  }
}
```

```bash
PI_DAP_TUI_ACTION=attach PI_DAP_TUI_PROFILE=py-attach \
PI_DAP_TUI_BREAKPOINT=$PWD/fixtures/python/attach_target.py PI_DAP_TUI_LINE=9 \
pi --no-extensions -e test/pi/fake-tui-stopped-provider.mjs \
  -e ../dotfiles/pi/.pi/agent/extensions/dap-host-policy.ts \
  -e dist/index.js --provider faux --model faux-1 --approve \
  --no-builtin-tools --dap
```

Observed attach card:

```text
● debug attach · profile py-attach
╭─ debug attach ───────────────────────────────── ✓ · attach · 237ms ╮
│ adapter python
│ state stopped
│ stop breakpoint
╰──────────────────────────────────────────────────────────────────────╯
```

The external target stayed alive and was cleaned up after the card capture.

## Limits

- The exit code and raw tmux transcript are intentionally not committed; the commands above reproduce them.

## Non-empty output card

`test/pi/fake-tui-output-provider.mjs` + `fixtures/python/tui_output.py` run launch → threads → pause → continue → output → terminate. The output card shows `[stdout] started`. Fixes required:

- thread cache is cleared on stop/continue so a `continue` after `pause` does not see stale `running` state;
- `output` waits up to 500ms for the first non-telemetry output event when the ring is empty.
