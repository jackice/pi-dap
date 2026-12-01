# ADR-002: Python P0 attach uses reverse connect with a fixed adapter port

Status: accepted for P0 (2026-12-01)

## Context

debugpy 1.8.22's adapter does not dial a debuggee that called `debugpy.listen()`. On `attach` it creates an internal server and emits `debugpyWaitingForServer`; the debuggee must connect to the adapter. A debuggee that treats `connect` as an outbound dial therefore never attaches.

The plan requires target-side cooperation that delivers a connection bound to the approved target, and forbids pretending identity continuity that was not verified.

## Decision

The P0 Python attach profile uses `listen: true`: pi-dap tells the adapter to listen on a fixed loopback port (`profile.port`), and the cooperating target calls `debugpy.connect()` to that port after waiting for it to be reachable. Before spawning the adapter, pi-dap verifies the approved `targetIdentity` (UID, PID, start identity). `connectionRef` is required. `listenerIdentity` is optional for this mode because the listener is the owned adapter, not an external service.

External-endpoint profiles keep the original requirement: `listenerIdentity` must match the process that owns the loopback listener, and the endpoint owner is verified before the attach request.

## Consequences

- A real debuggee connection is established only after identity verification.
- The target is never signalled by cleanup; terminate detaches and leaves the process alive.
- Users must arrange target-side cooperation (pass the adapter port to the target, or start the target with `debugpy.connect`). This is documented and surfaced by a clear error when the modes are mixed.
- Ordinary `debugpy.listen` attach remains unsupported rather than silently failing.
