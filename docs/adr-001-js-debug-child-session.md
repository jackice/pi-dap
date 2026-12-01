# ADR-001: Accept vscode-js-debug's internal `startDebugging` for single-target Node P0

Status: accepted for P0 (2026-12-01)

## Context

The selected adapter, vscode-js-debug 1.140.0, sends a `startDebugging` reverse request even for a single Node `pwa-node` launch. The adapter's `DapSessionManager` opens a second DAP connection for the target and waits for the client to connect back with the `__pendingTargetId` from that request. Rejecting the request leaves the target unstarted and no stopped events arrive.

The plan requires either a verified adapter version without the seam, a minimum child-session implementation added to P0 with approval, or marking JavaScript blocked.

## Decision

Accept only this internal reverse request for the `node` adapter, validate that the configuration type starts with `pwa-`, and open the child connection against the same loopback endpoint. The child connection becomes the request/event transport for the single root target. Its breakpoints are configured during the child handshake. No additional root, no nested depth, and no multi-target handle routing are exposed. Any other `startDebugging` request is rejected with a standard failure response.

## Consequences

- Node launch works against a real adapter and hits source breakpoints.
- The session still exposes exactly one root; child events are merged into the same state machine.
- Cleanup disconnects and disposes both connections, then reclaims the owned adapter process group.
- True multi-target JS debugging remains P1.
- New adapter versions that stop sending this request do not require client changes; the handler only runs when the request arrives.
