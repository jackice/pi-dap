#!/usr/bin/env node
// 确定性 DAP 适配器 fixture：覆盖握手、断点、控制、反向请求、输出与清理路径。
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";

const argv = process.argv.slice(2);
const modeArg = argv.find((arg) => arg.startsWith("--mode="));
const mode = modeArg === undefined ? "normal" : modeArg.slice("--mode=".length);
const listenArg = argv.find((arg) => arg.startsWith("--listen="));
const programArg = argv.find((arg) => arg.startsWith("--program="));
const requestLog = process.env.PI_FAKE_REQUEST_LOG;
const state = {
  seq: 0,
  launched: false,
  launchArgs: undefined,
  configDone: false,
  pendingLaunch: undefined,
  program: programArg?.slice("--program=".length),
  breakpoints: [],
  breakpointAttempts: 0,
  terminated: false,
  threadExitEmitted: false,
};
let write;
const queue = [];
let writable = false;

function send(frame) {
  state.seq += 1;
  write({ seq: state.seq, ...frame });
}

function respond(request, body) {
  send({ type: "response", request_seq: request.seq, success: true, command: request.command, ...(body === undefined ? {} : { body }) });
}

function fail(request, message) {
  send({ type: "response", request_seq: request.seq, success: false, command: request.command, message });
}

function emit(event, body) {
  send({ type: "event", event, ...(body === undefined ? {} : { body }) });
}

function schedule(fn, ms = 5) {
  setTimeout(fn, ms);
}

const handlers = {
  initialize(request) {
    const body = {
      supportsConfigurationDoneRequest: true,
      supportsTerminateRequest: true,
      supportsVariablePaging: true,
      supportsDelayedStackTraceLoading: true,
      supportsInvalidatedEvent: true,
      exceptionBreakpointFilters: [],
    };
    if (mode === "slow-initialize") {
      schedule(() => respond(request, body), 2_000);
      return "defer";
    }
    return body;
  },
  launch(request) {
    state.launched = true;
    state.launchArgs = request.arguments;
    state.program = request.arguments?.program ?? state.program;
    if (mode === "slow-launch") {
      state.pendingLaunch = request;
      scheduleFireInitialized();
      return "defer";
    }
    respond(request, {});
    scheduleFireInitialized();
  },
  attach(request) {
    state.launched = true;
    state.launchArgs = request.arguments;
    respond(request, {});
    scheduleFireInitialized();
  },
  setBreakpoints(request) {
    const requested = Array.isArray(request.arguments?.breakpoints) ? request.arguments.breakpoints : [];
    state.breakpoints = requested.map((entry) => entry.line);
    state.breakpointAttempts += 1;
    emit("output", { category: "telemetry", output: `setBreakpoints:[${state.breakpoints.join(",")}]\n` });
    if (mode === "breakpoint-timeout" && state.breakpointAttempts === 1) return "defer";
    respond(request, {
      breakpoints: requested.map((entry) => ({
        verified: mode !== "unverified",
        line: entry.line + (mode === "shift-lines" ? 1 : 0),
        source: request.arguments?.source,
      })),
    });
  },
  setExceptionBreakpoints(request) {
    respond(request, { breakpoints: [] });
  },
  configurationDone(request) {
    state.configDone = true;
    respond(request, {});
    if (state.pendingLaunch !== undefined) {
      const pending = state.pendingLaunch;
      state.pendingLaunch = undefined;
      schedule(() => respond(pending, {}), 10);
    }
    if (mode === "exit-on-config") {
      schedule(() => emit("exited", { exitCode: 0 }), 5);
      schedule(() => emit("terminated", {}), 10);
      return;
    }
    if (mode === "flood") {
      const line = "x".repeat(1000);
      for (let index = 0; index < 300; index += 1) emit("output", { category: "stdout", output: `${line}${index}\n` });
    }
    if (mode === "start-debugging") {
      send({
        seq: ++state.seq,
        type: "request",
        command: "startDebugging",
        arguments: { request: "attach", configuration: { type: "pwa-node" } },
      });
    }
    if (mode === "output") {
      emit("output", { category: "stdout", output: "hello 世界\n" });
      emit("output", { category: "stderr", output: "warn \u001b[31mred\u001b[0m\n" });
      emit("output", { category: "telemetry", output: "telemetry-secret\n" });
    }
    schedule(() => emit("stopped", { reason: "entry", threadId: 1, allThreadsStopped: true }), 8);
  },
  threads(request) {
    if (mode === "thread-exit" && !state.threadExitEmitted) {
      respond(request, { threads: [{ id: 1, name: "main" }, { id: 2, name: "worker" }] });
      schedule(() => {
        state.threadExitEmitted = true;
        emit("thread", { reason: "exited", threadId: 2 });
      }, 20);
      return;
    }
    respond(request, { threads: [{ id: 1, name: "main" }] });
  },
  stackTrace(request) {
    const start = request.arguments?.startFrame ?? 0;
    const levels = request.arguments?.levels ?? 20;
    const total = 25;
    const frames = [];
    for (let index = start; index < Math.min(total, start + levels); index += 1) {
      frames.push({
        id: 1000 + index,
        name: `frame-${index}`,
        source: { path: state.program ?? "/workspace/main.py" },
        line: 10 + index,
        column: 1,
      });
    }
    if (mode === "slow-query") {
      schedule(() => respond(request, { stackFrames: frames, totalFrames: total }), 500);
      return;
    }
    respond(request, { stackFrames: frames, totalFrames: total });
  },
  scopes(request) {
    respond(request, {
      scopes: [
        { name: "Locals", variablesReference: 100, expensive: false },
        { name: "Globals", variablesReference: 101, expensive: true },
      ],
    });
  },
  variables(request) {
    const reference = request.arguments?.variablesReference;
    const start = request.arguments?.start ?? 0;
    const count = request.arguments?.count ?? 30;
    const all = reference === 200 ? [0, 1] : Array.from({ length: 30 }, (_, index) => index);
    const slice = all.slice(start, start + count);
    respond(request, {
      variables: slice.map((index) => ({
        name: `var${index}`,
        value: `value-${index}`,
        type: "int",
        variablesReference: index === 5 ? 200 : 0,
      })),
    });
  },
  evaluate(request) {
    const expression = request.arguments?.expression ?? "";
    const delay = mode === "slow-eval" ? 200 : mode === "slow-query" ? 500 : 0;
    schedule(() => {
      respond(request, { result: expression.includes("boom") ? "0" : "42", type: "int", variablesReference: 0 });
      if (expression.includes("side-effect")) {
        emit("output", { category: "console", output: "side effect applied\n" });
      }
    }, delay);
  },
  continue(request) {
    respond(request, { allThreadsContinued: true });
    if (mode !== "no-continued") schedule(() => emit("continued", {}), 5);
  },
  next(request) {
    respondStep(request);
  },
  stepIn(request) {
    respondStep(request);
  },
  stepOut(request) {
    respondStep(request);
  },
  pause(request) {
    respond(request, {});
    if (mode !== "ignore-pause") schedule(() => emit("stopped", { reason: "pause", threadId: 1 }), 5);
  },
  terminate(request) {
    if (mode === "stubborn") {
      respond(request, {});
      return;
    }
    respond(request, {});
    state.terminated = true;
    return "defer";
  },
  disconnect(request) {
    if (mode === "disconnect-fail") {
      fail(request, "disconnect refused");
      return;
    }
    respond(request, {});
    if (mode !== "stubborn") schedule(() => process.exit(0), 5);
  },
  setVariable(request) {
    fail(request, "setVariable is not available in P0");
  },
  evaluate_repl(request) {
    fail(request, "repl is not available in P0");
  },
};

function respondStep(request) {
  if (mode === "continued-then-stopped") {
    schedule(() => emit("continued", {}), 5);
    schedule(() => respond(request, {}), 20);
    schedule(() => emit("stopped", { reason: "step", threadId: 1 }), 220);
    return "defer";
  }
  respond(request, {});
  if (mode === "slow-step") {
    schedule(() => emit("output", { category: "stdout", output: "step output\n" }), 5);
    schedule(() => emit("stopped", { reason: "step", threadId: 1 }), 150);
    return;
  }
  if (mode === "step-no-stop") return;
  schedule(() => emit("stopped", { reason: "step", threadId: 1 }), 5);
}

function scheduleFireInitialized() {
  if (mode === "no-initialized") return;
  schedule(() => {
    emit("initialized", {});
    if (mode === "reverse") {
      schedule(() => {
        send({
          seq: ++state.seq,
          type: "request",
          command: "runInTerminal",
          arguments: { kind: "integrated", cwd: "/tmp", args: ["echo", "hi"] },
        });
      }, 2);
    }
  });
}

function handle(request) {
  const handler = handlers[request.command];
  if (handler === undefined) {
    fail(request, `unsupported command: ${request.command}`);
    return;
  }
  const result = handler(request);
  if (result === "defer") return;
  if (result !== undefined) respond(request, result);
}

function handleFrame(message) {
  if (message.type === "response") {
    // 处理反向请求的响应。
    if (mode === "start-debugging" || mode === "reverse") {
      emit("output", { category: "telemetry", output: `reverse-response:${message.success}\n` });
    }
    return;
  }
  if (message.type === "request") {
    if (requestLog !== undefined) {
      appendFileSync(requestLog, `${JSON.stringify({ command: message.command, arguments: message.arguments })}\n`);
    }
    handle(message);
  }
}

function attachStream(stream) {
  write = (frame) => {
    queue.push(frame);
    flush();
  };
  writable = true;
  stream.on("error", () => undefined);
  flush();
}

let buffered = Buffer.alloc(0);
function onData(chunk) {
  buffered = Buffer.concat([buffered, chunk]);
  for (;;) {
    const end = buffered.indexOf("\r\n\r\n");
    if (end === -1) {
      if (buffered.length > 64 * 1024) process.exit(2);
      return;
    }
    const header = buffered.subarray(0, end).toString("ascii");
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (match === null) process.exit(2);
    const length = Number(match[1]);
    const start = end + 4;
    if (buffered.length < start + length) return;
    const body = buffered.subarray(start, start + length).toString("utf8");
    buffered = buffered.subarray(start + length);
    let message;
    try {
      message = JSON.parse(body);
    } catch {
      process.exit(2);
    }
    handleFrame(message);
  }
}

function flush() {
  if (!writable) return;
  for (const frame of queue.splice(0)) {
    const body = Buffer.from(JSON.stringify(frame), "utf8");
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  }
}

if (listenArg !== undefined) {
  const port = Number(listenArg.split(":").pop());
  const server = createServer((socket) => {
    attachStream(socket);
    socket.on("data", onData);
  });
  server.listen(port, "127.0.0.1", () => {
    process.stdout.write(`DAP server listening at: 127.0.0.1:${server.address().port}\n`);
  });
} else {
  attachStream(process.stdout);
  process.stdin.on("data", onData);
  process.stdin.on("end", () => process.exit(0));
  process.stdin.resume();
}

process.on("SIGTERM", () => {
  if (mode === "stubborn") return;
  process.exit(0);
});
