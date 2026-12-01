function compute(a, b) {
  const total = a + b;
  return total;
}

console.log(`WORKER_READY ${process.pid}`);
setInterval(() => {
  console.log("worker-tick", compute(2, 3));
}, 100);
