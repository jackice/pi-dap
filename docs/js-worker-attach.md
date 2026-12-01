# Node worker/fork attach status

## Direct worker/fork endpoint attach (PASS)

A forked worker that starts its own inspector endpoint can be attached to with the normal Node attach profile:

```js
const worker = fork("worker.js", [], {
  execArgv: ["--inspect=127.0.0.1:9229"],
  stdio: "inherit",
});
```

Profile: adapter `node`, host `127.0.0.1`, port `9229`, targetIdentity/listenerIdentity of the worker PID, `connectionRef`. The fixture `fixtures/node/worker_parent.cjs` + `worker.js` and `test/e2e/p1-node-worker.test.ts` cover breakpoint, stack, locals and detach-with-worker-alive.

## Parent auto-attach / hierarchical multi-target (NOT_RUN)

Automatic attachment to multiple child processes started by js-debug (`autoAttachChildProcesses`) requires the planned P1 child-target registry:

- per-child session identity and thread namespacing,
- handles bound to a child target,
- routing continue/step/stack/scopes to the owning child,
- child-first cleanup and the 4-child/depth-2 limit.

The current client accepts one internal js-debug child connection as the single root transport (ADR-001); it is not a substitute for hierarchical multi-target support.
