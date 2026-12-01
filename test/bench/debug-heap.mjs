import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DebugView } = require("@jackice/pi-ui/views/debug");

if (typeof globalThis.gc !== "function") {
  console.error("run with --expose-gc");
  process.exit(1);
}

const theme = { fg: (_tone, text) => text, bold: (text) => text };
const model = {
  kind: "variables",
  title: "debug variables",
  action: "variables",
  toolStatus: "success",
  variables: Array.from({ length: 30 }, (_, index) => ({
    name: `value${index}`,
    type: "int",
    valuePreview: `${index}`,
    hasChildren: index % 5 === 0,
  })),
};

const rounds = [];
for (let round = 0; round < 10; round += 1) {
  for (let index = 0; index < 100; index += 1) {
    const view = new DebugView(theme, { model, expanded: true });
    view.render(120);
  }
  globalThis.gc();
  rounds.push(process.memoryUsage().heapUsed / 1024 / 1024);
}
const lastThree = rounds.slice(-3);
const growth = Math.max(...lastThree) - Math.min(...lastThree);
console.log(
  JSON.stringify(
    {
      env: { node: process.version, platform: process.platform, arch: process.arch },
      cards: 1000,
      roundsMiB: rounds.map((value) => Number(value.toFixed(2))),
      lastThreeSpreadMiB: Number(growth.toFixed(3)),
      retainedGrowthUnder5MiB: growth <= 5,
    },
    null,
    2,
  ),
);
