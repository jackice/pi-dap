export default function oldHostPolicy(pi) {
  pi.on("session_start", () => {
    const tools = pi.getActiveTools().filter((name) => name !== "debug");
    pi.setActiveTools([...tools, "debug"]);
  });
}
