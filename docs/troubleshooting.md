# Troubleshooting

## `/dap on` reports the host bridge is not connected

Install a host policy extension and ensure it is loaded in the main session. `pi-dap` deliberately does not manage the tool list itself. Direct `debug` calls are denied until `pi-dap:policy:v1:check` confirms the current scope.

## `E_ADAPTER` / adapter not found

Run `/dap status`, then verify the binary:

```bash
uv run -m debugpy.adapter --help
dlv version
lldb-dap --version
node /path/to/dapDebugServer.js --help
```

Configure an absolute command in `adapters.<id>.command` when PATH discovery picks the wrong interpreter (common with uv-managed Python shims).

## Python attach never connects

P0 uses reverse connect. Start the target so it calls `debugpy.connect(("127.0.0.1", port))` after the adapter port is reachable, and configure the profile with `"listen": true`. A target that calls `debugpy.listen()` is a different topology and is rejected/unsupported.

## Breakpoints stay unverified

- Confirm the file path is the same path the adapter reports (use `pathMappings` for containers/remote layouts).
- JS source maps require a real compiled fixture; unbuilt sources resolve to generated files.
- The target must be stopped before stack/scope queries. Running threads are rejected.

## JS launch stops working after an adapter upgrade

Check whether the adapter still sends `startDebugging`. ADR-001 describes the accepted internal sub-session. A new adapter that requires real multi-target routing is P1.

## `cleanup_failed`

When an owned adapter process group could not be confirmed reaped, `terminate` keeps the evidence and permits a bounded retry. Inspect processes with the recorded PID before acting:

```bash
ps -o pid,ppid,lstart,command -p <pid>
```

Do not use blanket `kill` commands. External targets are never signalled by this extension.

If an external attach reports `target: unknown` with `external target disconnect failed`, all owned adapter resources may already be released while the adapter could not confirm that the external target detached. Verify the external target manually (it is never signalled by pi-dap), then retry `terminate` with `acknowledge_detach: true` to clear the cleanup gate. The result still reports `target: unknown`; the flag is only an acknowledgement after manual verification and never bypasses owned process cleanup.

## Cancelled `evaluate`

Cancelling an `evaluate` tool call only cancels the local wait. If the request was already sent to the adapter, the target may still execute the expression; pi-dap reports this warning rather than pretending the remote side effect was undone.

## JDT LS fails to start

- Latest JDT LS snapshots require Java 25; set `java.javaHome` to a matching JDK.
- `java.javaDebugPlugin` must point to `com.microsoft.java.debug.plugin-*.jar` from the java-debug VSIX.
- If `vscode.java.startDebugSession` is missing, the java-debug bundle was not loaded; the bridge appends it to a generated JDT LS config copy, so check the jar path and that the JDT LS `config_*` directory exists.

## Java JDWP attach

Start the target with a loopback JDWP listener, for example:

```bash
java -agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:5005 -cp out com.example.App
```

Use a Java attach profile with `host`/`port`, `targetIdentity`, `listenerIdentity`, `connectionRef` and `sourcePaths`. The target is never signalled by pi-dap; detach leaves it alive.

## Java stack frames have no source location

Set `sourcePaths` in the Java launch profile (e.g. `["src"]`). Without an imported JDT LS project, java-debug cannot infer source roots from `classPaths` alone.

## Delve reports "could not find statement" on attach

The target was built optimized. Rebuild with debug info:

```bash
go build -gcflags="all=-N -l" -o app .
```

Optimized Go binaries inline small functions, so a source line inside the inlined body has no statement for Delve to place a breakpoint on. Delve launch (`mode: debug`) already applies debug flags; PID attach does not.

## Rust on macOS reports permission failures

Taskgated/entitlement restrictions can block `lldb-dap` attach or launch in some shells. Run the probe from a normal terminal, record `NOT_RUN` if the OS denies it, and do not mark the path supported.
