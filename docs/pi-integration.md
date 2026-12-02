# Real Pi integration probe

A headless Pi 1.7.0 run with a scripted `faux` provider verifies real extension loading, host reconcile, tool declaration, execution, and the no-bridge path without calling a model.

## Files

- `test/pi/fake-provider.mjs` — registers a faux provider; records each provider request (tool names, parameters, messages) to `PI_DAP_CAPTURE`; calls `debug action=status` only when the tool is declared.

## Commands

Enabled (host policy + pi-dap + `--dap`):

```bash
rm -f /tmp/pi-dap-capture.jsonl
PI_CODING_AGENT_DIR=/tmp/pi-dap-agent PI_DAP_CAPTURE=/tmp/pi-dap-capture.jsonl pi \
  --no-extensions \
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
| `PI_DAP_HOST_ROLE=restricted` | `[]` | restricted role stays hidden even with `--dap` |

The captured tool result message contains `content` with the model text plus a `details` object. Providers that serialize the whole message would see it; Pi's built-in serializers are expected to project `content` only (static evidence in `pi-ai`). A real provider request probe (local HTTP OpenAI/Anthropic endpoint) remains NOT_RUN; this probe uses a faux provider and therefore does not prove provider-specific serialization.

## Session serial handshake (v1 compatible)

The host adds a monotonic `sessionSerial` to each `pi-dap:policy:v1:reconcile` message: it starts at 0, increments once at each host `session_start` entry, and stays constant across `session_tree`/`session_before_compact` scope rotation. Before the first `session_start` the field is omitted.

- `pi-dap` increments its own serial at `session_start` and accepts only a message with the matching serial; a strictly future serial (host-first) is held as a candidate until that session start, older serials are rejected, and a supplied reply must echo `sessionSerial`.
- A host-first reconcile is answered with `enabled: false` until the extension enters the session, then the extension verifies the candidate scope with a synchronous `check` and emits `changed` so the host recomputes active tools before the first provider request.
- `tree`/`compact` keep the serial but rotate the scope; the new scope is verified with `check` and does not revive a discarded automatic request.
- Once a serial field is observed, a field-less reconcile is rejected. A legacy host that never sends the field keeps the original handshake.

## Real OpenAI-compatible provider payload

`test/pi/fake-openai-server.mjs` is a local `POST /v1/chat/completions` SSE server. `test/pi/fake-http-provider.mjs` registers it as `openai-completions`. This exercises Pi's real provider serializer instead of the faux in-process provider.

```bash
PI_DAP_HTTP_CAPTURE=/tmp/pi-dap-http.jsonl PI_DAP_HTTP_PORT=18999 \
  node test/pi/fake-openai-server.mjs &
PI_CODING_AGENT_DIR=/tmp/pi-dap-agent PI_FAKE_HTTP_BASE=http://127.0.0.1:18999/v1 \
  pi --no-extensions \
    -e "$PWD/test/pi/fake-http-provider.mjs" \
    -e "$PWD/../dotfiles/pi/.pi/agent/extensions/dap-host-policy.ts" \
    -e "$PWD/dist/index.js" \
    --provider fake-http --model fake-1 --approve --no-builtin-tools --dap \
    -p "run debug status"
```

Observed:

| Scenario | Serialized tools | Tool message | `details` key |
|---|---|---|---|
| enabled (`--dap`) | `["debug"]` | `role: "tool"`, `content: "status — …"`, `tool_call_id` | absent |
| disabled | `[]` | no tool call | absent |

The second enabled request contained the tool result in model-visible form only; `details` and opaque handles were not present. This satisfies U04 for the OpenAI-compatible serializer. Anthropic/Responses serializers and compaction-time provider payloads remain NOT_RUN.

## Real Anthropic-messages payload

`test/pi/fake-anthropic-server.mjs` implements Anthropic SSE (`message_start`, `tool_use`, `message_delta`, `message_stop`). `test/pi/fake-anthropic-provider.mjs` registers it as `anthropic-messages`.

```bash
PI_DAP_HTTP_CAPTURE=/tmp/pi-dap-anthropic.jsonl PI_DAP_HTTP_PORT=18998 \
  node test/pi/fake-anthropic-server.mjs &
PI_CODING_AGENT_DIR=/tmp/pi-dap-agent PI_FAKE_ANTHROPIC_BASE=http://127.0.0.1:18998 \
  pi --no-extensions \
    -e test/pi/fake-anthropic-provider.mjs \
    -e ../dotfiles/pi/.pi/agent/extensions/dap-host-policy.ts \
    -e dist/index.js \
    --provider fake-anthropic --model fake-1 --approve --no-builtin-tools --dap \
    -p "run debug status"
```

Observed: tools `["debug"]`; the tool result is serialized as `{"type":"tool_result","content":"status — …","is_error":false}` with no `details` and no handles. Responses API remains NOT_RUN.

## Real OpenAI Responses payload

`test/pi/fake-responses-server.mjs` implements Responses SSE (`response.created`, `function_call`, `function_call_arguments`, `response.completed`). `test/pi/fake-responses-provider.mjs` registers it as `openai-responses`.

```bash
PI_DAP_HTTP_CAPTURE=/tmp/pi-dap-responses.jsonl PI_DAP_HTTP_PORT=18997 \
  node test/pi/fake-responses-server.mjs &
PI_CODING_AGENT_DIR=/tmp/pi-dap-agent PI_FAKE_RESPONSES_BASE=http://127.0.0.1:18997/v1 \
  pi --no-extensions \
    -e test/pi/fake-responses-provider.mjs \
    -e ../dotfiles/pi/.pi/agent/extensions/dap-host-policy.ts \
    -e dist/index.js \
    --provider fake-responses --model fake-1 --approve --no-builtin-tools --dap \
    -p "run debug status"
```

Observed: tools `["debug"]`; the tool result is serialized as `{"type":"function_call_output","call_id":"…","output":"status — …"}` with no `details` or handles.
