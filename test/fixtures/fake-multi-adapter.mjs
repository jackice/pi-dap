#!/usr/bin/env node
// 多连接 DAP fixture：根连接发送 startDebugging，第二个连接作为 child target。
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";

const port = Number(process.argv[process.argv.length - 2]);
const host = process.argv[process.argv.length - 1];
const modeArg = process.argv.slice(2).find((arg) => arg.startsWith("--mode="));
const mode = modeArg === undefined ? "normal" : modeArg.slice("--mode=".length);
const requestLog = process.env.PI_FAKE_REQUEST_LOG;
const source = process.env.PI_FAKE_SOURCE ?? "/tmp/child.js";
let connectionIndex = 0;
let rootWrite;
let rootSeq = 1;
let parentWrite;
let childWrite;
let manyResponses = 0;
let manyAccepted = 0;
let manyReady = 0;
let manySettled = false;

function send(write, frame) {
  const body = Buffer.from(JSON.stringify(frame), "utf8");
  write.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"), body]));
}

function response(write, request, body) {
  send(write, { seq: 1, type: "response", request_seq: request.seq, success: true, command: request.command, ...(body === undefined ? {} : { body }) });
}

function errorResponse(write, request, message) {
  send(write, { seq: 1, type: "response", request_seq: request.seq, success: false, command: request.command, message });
}

function event(write, event, body) {
  send(write, { seq: 1, type: "event", event, ...(body === undefined ? {} : { body }) });
}

function marker(text) {
  if (rootWrite !== undefined) event(rootWrite, "output", { category: "telemetry", output: `marker:${text}\n` });
}

function sendStartDebugging(id, name) {
  if (rootWrite === undefined) return;
  send(rootWrite, {
    seq: rootSeq++,
    type: "request",
    command: "startDebugging",
    arguments: {
      request: "launch",
      configuration: { type: "pwa-node", name, __pendingTargetId: id },
    },
  });
}

function checkManySettled() {
  if (mode !== "many-children" || manySettled || manyResponses < 6) return;
  if (manyReady >= manyAccepted) {
    manySettled = true;
    marker("many-children-settled");
  }
}

function attach(socket, role) {
  let buffer = Buffer.alloc(0);
  const write = {
    write(chunk) {
      socket.write(chunk);
    },
  };
  if (role === "root") rootWrite = write;
  else if (role === "parent") parentWrite = write;
  else childWrite = write;
  const isRoot = role === "root";
  socket.on("error", () => undefined);
  if (!isRoot) marker(`child-connected:${role}`);
  socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      const header = buffer.subarray(0, end).toString("ascii");
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (match === null) return;
      const length = Number(match[1]);
      const start = end + 4;
      if (buffer.length < start + length) return;
      const message = JSON.parse(buffer.subarray(start, start + length).toString("utf8"));
      buffer = buffer.subarray(start + length);
      if (message.type === "response") {
        if (mode === "many-children" && message.command === "startDebugging") {
          manyResponses += 1;
          if (message.success === true) manyAccepted += 1;
          checkManySettled();
        }
        continue;
      }
      handle(message, write, role);
    }
  });
}

function handle(request, write, role) {
  if (requestLog !== undefined) {
    appendFileSync(requestLog, `${JSON.stringify({ command: request.command, arguments: request.arguments })}\n`);
  }
  const isRoot = role === "root";
  const isWorker = role === "worker";
  switch (request.command) {
    case "initialize": {
      const capabilities = {
        supportsConfigurationDoneRequest: true,
        supportsTerminateRequest: true,
        supportsVariablePaging: true,
        supportsStartDebuggingRequest: true,
        supportsDelayedStackTraceLoading: true,
      };
      if (!isRoot && mode === "child-init-fail") {
        errorResponse(write, request, "child initialize failed");
        marker(`child-init-fail:${role}`);
        return;
      }
      if (!isRoot && mode === "slow-child-init") {
        marker(`child-init:${role}`);
        setTimeout(() => response(write, request, capabilities), 300);
        return;
      }
      response(write, request, capabilities);
      return;
    }
    case "launch":
    case "attach":
      if (!isRoot && mode === "child-launch-fail") {
        errorResponse(write, request, "child launch failed");
        marker(`child-launch-fail:${role}`);
        return;
      }
      response(write, request, {});
      if (!isRoot && mode === "slow-child-launch") {
        marker(`child-launch:${role}`);
        setTimeout(() => event(write, "initialized", {}), 300);
        return;
      }
      if (!isRoot && mode === "child-init-isolation" && role === "parent") {
        marker(`parent-launch-waiting:${role}`);
        setTimeout(() => event(write, "initialized", {}), 1_000);
        return;
      }
      event(write, "initialized", {});
      if (role === "parent" && (mode === "step-isolation" || mode.startsWith("aggregation"))) {
        setTimeout(() => event(write, "stopped", { reason: "entry", threadId: 1, allThreadsStopped: true }), 20);
      }
      if (isWorker) {
        setTimeout(() => {
          event(write, "stopped", { reason: "breakpoint", threadId: 1, allThreadsStopped: true });
        }, 100);
      }
      return;
    case "setBreakpoints":
      response(write, request, {
        breakpoints: (request.arguments?.breakpoints ?? []).map((entry) => ({ verified: true, line: entry.line })),
      });
      return;
    case "setExceptionBreakpoints":
      response(write, request, { breakpoints: [] });
      return;
    case "configurationDone":
      if (!isRoot && mode === "child-config-fail") {
        errorResponse(write, request, "child configurationDone failed");
        marker(`child-config-fail:${role}`);
        return;
      }
      response(write, request, {});
      if (!isRoot) {
        if (mode === "many-children") {
          manyReady += 1;
          checkManySettled();
        }
        return;
      }
      if (isRoot) {
        if (mode === "many-children") {
          setTimeout(() => {
            for (let index = 1; index <= 6; index += 1) sendStartDebugging(`bulk-${index}`, `bulk-${index}`);
          }, 20);
          return;
        }
        if (mode === "child-init-isolation") {
          setTimeout(() => {
            sendStartDebugging("parent-1", "parent");
            sendStartDebugging("worker-1", "worker");
          }, 20);
          return;
        }
        if (mode === "step-isolation" || mode.startsWith("aggregation")) {
          setTimeout(() => sendStartDebugging("parent-1", "parent"), 20);
          setTimeout(() => sendStartDebugging("worker-1", "worker"), 120);
          return;
        }
        if (
          mode === "slow-child-init" ||
          mode === "slow-child-launch" ||
          mode === "child-init-fail" ||
          mode === "child-launch-fail" ||
          mode === "child-config-fail"
        ) {
          setTimeout(() => sendStartDebugging("single-1", "single"), 20);
          return;
        }
        setTimeout(() => {
          sendStartDebugging("parent-1", "parent");
          setTimeout(() => sendStartDebugging("worker-1", "worker"), 120);
        }, 20);
      }
      return;
    case "threads":
      response(write, request, { threads: [{ id: 1, name: role, stopped: true }] });
      return;
    case "stackTrace":
      response(write, request, {
        stackFrames: [{ id: 100, name: `${role}Frame`, source: { path: source }, line: isWorker ? 2 : 1, column: 1 }],
        totalFrames: 1,
      });
      return;
    case "scopes":
      response(write, request, { scopes: [{ name: "Locals", variablesReference: 100, expensive: false }] });
      return;
    case "variables":
      response(write, request, {
        variables: [
          { name: "a", value: "2", type: "int", variablesReference: 0 },
          { name: "b", value: "3", type: "int", variablesReference: 0 },
        ],
      });
      return;
    case "next":
      response(write, request, {});
      if (mode === "step-isolation") {
        setTimeout(() => {
          if (childWrite !== undefined) {
            event(childWrite, "stopped", { reason: "breakpoint", threadId: 1, allThreadsStopped: true });
          }
        }, 50);
        setTimeout(() => {
          event(write, "stopped", { reason: "step", threadId: 1, allThreadsStopped: true });
        }, 250);
        return;
      }
      return;
    case "continue":
      response(write, request, {});
      if (mode === "aggregation-child-exit" && role === "parent") {
        setTimeout(() => {
          if (childWrite !== undefined) event(childWrite, "exited", { exitCode: 0 });
        }, 50);
      }
      return;
    case "stepIn":
    case "stepOut":
    case "pause":
      response(write, request, {});
      return;
    case "disconnect":
    case "terminate":
      response(write, request, {});
      socketEnd(write);
      return;
    default:
      response(write, request, {});
  }
}

function socketEnd(write) {
  if (write === rootWrite) rootWrite = undefined;
  if (write === parentWrite) parentWrite = undefined;
  if (write === childWrite) childWrite = undefined;
}

const server = createServer((socket) => {
  const role = connectionIndex === 0 ? "root" : connectionIndex === 1 ? "parent" : "worker";
  connectionIndex += 1;
  attach(socket, role);
});
server.listen(port, host, () => {
  process.stdout.write(`Debug server listening at ${host}:${server.address().port}\n`);
});
