# Linux verification container

The existing `pi-lsp-linux` container is `node:22-bookworm-slim` for `linux/amd64`, running on an arm64 host through emulation. Docker with a privileged, `--init` arm64 container was used for the accepted Linux run.

## Accepted run (Linux aarch64, native)

```bash
docker commit pi-dap-linux-arm pi-dap-linux-arm-base
docker run -d --init --privileged --platform linux/arm64 \
  --name pi-dap-linux-arm \
  -v /tmp/pi-lsp-linux:/work -w /work \
  pi-dap-linux-arm-base sleep infinity
```

Toolchain inside the container:

| Tool | Version |
|---|---|
| Debian | 12 (bookworm) |
| Node | 22.23.5 |
| Python / debugpy | 3.11.2 / 1.8.22 (venv at `fixtures/python/.venv`) |
| Go / Delve | 1.25.5 / 1.27.2 |
| lldb-vscode | LLVM 14 (`/usr/lib/llvm-14/bin/lldb-vscode`) |
| rustc / cargo | 1.63.0 |

Java extras (JDK 25 + JDT LS + java-debug from the host `.tools`):

```bash
mkdir -p /work/jdk25
curl -L -o /tmp/jdk25.tar.gz \
  'https://api.adoptium.net/v3/binary/latest/25/ga/linux/aarch64/jdk/hotspot/normal/eclipse'
tar -C /work/jdk25 --strip-components=1 -xzf /tmp/jdk25.tar.gz
rsync -a /host/pi-dap/.tools/jdtls/ /work/jdtls/
rsync -a /host/pi-dap/.tools/java-debug/ /work/java-debug/
```

Build fixtures and run:

```bash
cd /work/pi-dap
npm ci
fixtures/python/.venv/bin/python -m pip install debugpy
cd fixtures/rust && rm -rf target Cargo.lock && cargo build
cd /work/vscode-js-debug && npm install --ignore-scripts && npx gulp dapDebugServer

cd /work/pi-dap
PI_DAP_LLDB=/usr/lib/llvm-14/bin/lldb-vscode \
PI_DAP_JS_DEBUG_SERVER=/work/vscode-js-debug/dist/src/dapDebugServer.js \
PI_DAP_DLV=/usr/local/bin/dlv \
PATH=/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin \
PI_DAP_JDTLS_HOME=/work/jdtls \
PI_DAP_JAVA_DEBUG=/work/java-debug/extension/server/com.microsoft.java.debug.plugin-0.53.2.jar \
PI_DAP_JAVA_HOME=/work/jdk25 \
npx vitest run
```

`--init` matters: without a reaper PID 1, terminated debuggees stay as zombies and the process-group ownership check correctly reports `cleanup_failed`. `--privileged`/`SYS_PTRACE` matters for Delve and lldb.

## Not accepted: linux/amd64 via emulation

The original `pi-lsp-linux` container is `linux/amd64` on an arm64 host. debugpy and Node passed, but Delve returned `input/output error` and lldb failed to launch even with `--privileged --init`. This is an emulation/ptrace limitation, not a code failure. Linux x64 remains NOT_RUN until executed on a real x64 host.
