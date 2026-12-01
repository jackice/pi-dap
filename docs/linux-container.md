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

## Accepted run (Linux x64, native Ubuntu 24.04.3)

| Tool | Version |
|---|---|
| Ubuntu | 24.04.3 LTS, x86_64, 2 vCPU |
| Node / npm | 22.23.5 / 10.9.9 |
| Go / Delve | 1.25.5 / 1.27.2 |
| LLVM lldb-dap | 18 |
| Python / debugpy | 3.12.3 / 1.8.22 |
| rustc / cargo | 1.75.0 |
| JDK | Temurin 25.0.5.1 |
| JDT LS / java-debug | copied from macOS `.tools`, `config_linux`, 0.53.2 |

```bash
apt-get install -y build-essential python3-venv unzip procps lsof rustc cargo lldb
python3 -m venv /opt/pi-dap-venv
/opt/pi-dap-venv/bin/python -m ensurepip --upgrade
/opt/pi-dap-venv/bin/python -m pip install debugpy

GOPROXY=https://goproxy.cn,direct GOSUMDB=off GOBIN=/usr/local/bin \
  go install github.com/go-delve/delve/cmd/dlv@latest

# JDK 25 x64 (Adoptium API was unstable; use the Tsinghua mirror)
curl -L -o /tmp/jdk25.tar.gz \
  https://mirrors.tuna.tsinghua.edu.cn/Adoptium/25/jdk/x64/linux/OpenJDK25U-jdk_x64_linux_hotspot_25.0.5.1_2.tar.gz
mkdir -p /opt/jdk25 && tar -C /opt/jdk25 --strip-components=1 -xzf /tmp/jdk25.tar.gz

rsync -a --exclude node_modules --exclude .tools --exclude .git ./ host:/root/pi-dap/
rsync -a .tools/jdtls host:/root/pi-dap/.tools/
rsync -a .tools/java-debug host:/root/pi-dap/.tools/
# js-debug is a CommonJS bundle: copy package.json as well, or the repo's
# "type": "module" makes Node load dapDebugServer.js as ESM and fail.
rsync -a .tools/vscode-js-debug/dist .tools/vscode-js-debug/package.json \
  host:/root/pi-dap/.tools/vscode-js-debug/

cd /root/pi-dap && npm ci --registry=https://registry.npmmirror.com
ln -sfn /opt/pi-dap-venv fixtures/python/.venv
(cd fixtures/rust && rm -rf target Cargo.lock && cargo build)

PATH=/opt/jdk25/bin:/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin \
PI_DAP_DLV=/usr/local/bin/dlv \
PI_DAP_LLDB=/usr/lib/llvm-18/bin/lldb-dap \
PI_DAP_JS_DEBUG_SERVER=/root/pi-dap/.tools/vscode-js-debug/dist/src/dapDebugServer.js \
PI_DAP_JDTLS_HOME=/root/pi-dap/.tools/jdtls \
PI_DAP_JAVA_DEBUG=/root/pi-dap/.tools/java-debug/extension/server/com.microsoft.java.debug.plugin-0.53.2.jar \
PI_DAP_JAVA_HOME=/opt/jdk25 \
npx vitest run
```

Result: `88 passed + 2 skipped` in 25 files; the two skipped tests are Maven/Gradle build-tool fixtures (no Maven/Gradle installed on the host). Java launch, JDWP attach, Java faults, Go/Rust/Python/Node e2e all pass.

## Not accepted: linux/amd64 via emulation

The original `pi-lsp-linux` container is `linux/amd64` on an arm64 host. debugpy and Node passed, but Delve returned `input/output error` and lldb failed to launch even with `--privileged --init`. This is an emulation/ptrace limitation, not a code failure; the native x64 run above is the accepted path.
