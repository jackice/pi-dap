#!/usr/bin/env node
// 启动失败测试 fixture：忽略 SIGTERM，可模拟不输出 endpoint 或公布不可连接端口。
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const modeArg = args.find((arg) => arg.startsWith("--mode="));
const mode = modeArg === undefined ? "no-endpoint" : modeArg.slice("--mode=".length);
const announceArg = args.find((arg) => arg.startsWith("--announce="));
const announcePort = announceArg === undefined ? undefined : Number(announceArg.slice("--announce=".length));
const pidFile = process.env.PI_FAKE_PID_FILE;
if (pidFile !== undefined) appendFileSync(pidFile, `${process.pid}\n`);

process.on("SIGTERM", () => {});
if (mode === "bad-endpoint" && announcePort !== undefined) {
  process.stdout.write(`Debug server listening at 127.0.0.1:${announcePort}\n`);
}
setInterval(() => {}, 1_000);
