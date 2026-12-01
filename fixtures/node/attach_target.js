function compute(a, b) {
  const total = a + b;
  return total;
}

console.log(`READY ${process.pid}`);
setInterval(() => {
  console.log("tick", compute(2, 3));
}, 100);
