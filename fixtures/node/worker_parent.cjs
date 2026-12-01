const { fork } = require("node:child_process");
const { join } = require("node:path");

const port = process.env.WORKER_PORT;
const worker = fork(join(__dirname, "worker.js"), [], {
  execArgv: [`--inspect=127.0.0.1:${port}`],
  stdio: "inherit",
});
process.on("SIGTERM", () => worker.kill("SIGKILL"));
setInterval(() => undefined, 1000);
