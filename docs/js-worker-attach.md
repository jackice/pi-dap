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

## Child registry (validated synthetically)

`test/integration/multi-target.test.ts` + `test/fixtures/fake-multi-adapter.mjs` validate the registry with two child connections: root sends `startDebugging` for a parent target and a secondary worker; worker threads are namespaced (`[worker] …`), stack/scopes/variables are routed to the worker connection, and cleanup disconnects children first.

## Parent auto-attach / hierarchical multi-target (PASS)

`autoAttachChildProcesses: true` now creates real child sessions for forked workers. Root cause found via js-debug trace: the second `startDebugging` request arrives on the **promoted parent child connection**, which had no reverse-request handler; the client replied `unsupported reverse request: startDebugging`. Registering the handler on every child connection fixed it.

The registry provides:

- per-child session identity and thread namespacing,
- handles bound to a child target,
- routing continue/step/stack/scopes to the owning child,
- child-first cleanup and the 4-child/depth-2 limit.

Verified with a real forked worker: worker thread is namespaced (`[worker.js …]`), stack resolves to `worker.js:2`, locals `a=2,b=3`, and cleanup leaves no residual processes.
