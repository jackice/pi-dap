const { fork } = require("node:child_process");
const { join } = require("node:path");

const worker = fork(join(__dirname, "worker.js"), [], { stdio: "inherit", execArgv: ["--inspect=127.0.0.1:0"] });
process.on("SIGTERM", () => worker.kill("SIGKILL"));
setInterval(() => undefined, 1000);
