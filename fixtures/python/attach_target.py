import debugpy
import os
import socket
import sys
import time


def compute(a, b):
    total = a + b
    return total


def main():
    port = int(sys.argv[1])
    print(f"READY {os.getpid()} {port}", flush=True)
    for _ in range(400):
        try:
            probe = socket.create_connection(("127.0.0.1", port), timeout=0.2)
            probe.close()
            break
        except OSError:
            time.sleep(0.05)
    debugpy.connect(("127.0.0.1", port))
    debugpy.wait_for_client()
    value = compute(2, 3)
    print(f"result={value}", flush=True)


if __name__ == "__main__":
    main()
