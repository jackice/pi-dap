# Real Pi integration probe

A headless Pi 1.7.0 run with a scripted `faux` provider verifies real extension loading, host reconcile, tool declaration, execution, and the no-bridge path without calling a model.

## Files

- `test/pi/fake-provider.mjs` — registers a faux provider; records each provider request (tool names, parameters, messages) to `PI_DAP_CAPTURE`; calls `debug action=status` only when the tool is declared.

## Commands

Enabled (host policy + pi-dap + `--dap`):

```bash
rm -f /tmp/pi-dap-capture.jsonl
PI_DAP_CAPTURE=/tmp/pi-dap-capture.jsonl pi \
  --agent-dir /tmp/pi-dap-agent --no-extensions \
  -e test/pi/fake-provider.mjs \
  -e ../dotfiles/pi/.pi/agent/extensions/dap-host-policy.ts \
  -e dist/index.js \
  --provider faux --model faux-1 --approve --no-builtin-tools --dap \
  -p "run debug status"
```

Disabled (no `--dap`): same command without `--dap`.
No bridge (only pi-dap + `--dap`): omit the host-policy `-e` path.
Reverse load order: put `-e dist/index.js` before the host policy.

## Observed

| Scenario | Provider tool names | Result |
|---|---|---|
| host policy + pi-dap + `--dap` | `["debug"]` on both calls | model calls `debug action=status`; tool result `status: ok, state: terminated` |
| host policy + pi-dap, no `--dap` | `[]` | no debug declaration, model answers `no-debug` |
| pi-dap + `--dap`, no host bridge | `[]` | no debug declaration even with the flag |
| reversed extension load order | `["debug"]` on both calls | same enabled behavior |

The captured tool result message contains `content` with the model text plus a `details` object. Providers that serialize the whole message would see it; Pi's built-in serializers are expected to project `content` only (static evidence in `pi-ai`). A real provider request probe (local HTTP OpenAI/Anthropic endpoint) remains NOT_RUN; this probe uses a faux provider and therefore does not prove provider-specific serialization.
