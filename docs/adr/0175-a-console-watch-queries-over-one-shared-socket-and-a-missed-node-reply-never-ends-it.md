# A console watch queries over one shared socket, and a missed /node reply never ends it

- Status: Accepted
- Date: 2026-12-24

## Context

In v0.10.2 the Mixer found a live desk, started watching, and fell back to "Not watching" within
seconds. Two things combined:

1. `queryConsole` opens a UDP socket per request, so the channel poll (96 to 145 `/node` reads per
   tick) reached the desk from a new source port every few milliseconds. This console family
   silently ignores clients past its cap (ADR-0063, `docs/discovery/1490-m32r-node-walk-timeout.md`).
2. The first read to run out of retries threw away the whole walk and pushed `{ error }`. The
   renderer turned that into `liveStateStatus: 'error'`, although main was still polling.

Booth Buddy stays connected to the same desk with one long-lived socket. It treats any packet in the
last 3 seconds as online and an unanswered query as a value it does not have yet.

## Decision

- The poll and the heartbeat of one watch share one socket (`console-shared-socket.ts`). A socket
  error retires it and the next query opens a fresh one. Meters keep their own socket (ADR-0069).
- A missed read keeps that path's last value and is logged. A walk fails only after 3 misses in a
  row, or when that walk read no channel in full, whatever values are held. A channel never read in
  full is left out.
- `{ error }` on `console-live-state` is a message, not the end of the watch. Only stopping, or a
  failed start, ends it. Reachability stays the heartbeat's job (ADR-0079).
  Reopening after a socket error is the one exception to ADR-0079's rule that a degraded path creates
  no new socket: the errored one is closed first, so there is never more than one.

## Consequences

The desk sees two steady clients per watch, and lost datagrams cost one value one refresh. A value
that keeps missing while the rest answer stays on screen without its own age; each miss is logged.
One-shot reads (identity, card map, scene capture, EQ write) still open their own sockets.

The client-cap explanation for the missed replies is the documented theory, not a packet capture.
Tolerating misses is correct whatever causes them.
