# Recorder tracks are named by resolving the console's card routing, falling back to "card N = strip N" marked assumed

- Status: Accepted
- Date: 2026-12-20
- Issue: #1942 (part of epic #1933)
- Related: [ADR-0168](0168-session-regains-a-scoped-mixer-groups-sends-routing-and-plugins-for-virtual-soundcheck-and-recording-supersedes-adr-0160s-no-daw-scope.md) (session mixer scope), [ADR-0075](0075-the-console-ipc-surface-is-read-only-by-construction-two-read-channels-guarded-by-a-source-scan-gate.md) (read-only console IPC), ADR-0006 / ADR-0013 (console network consent), ADR-0060 (read-only OSC guard), [ADR-0170](0170-multitrack-recording-is-a-record-tab-mode-with-record-rigs-of-its-own-and-storagedir-is-the-one-recording-folder.md) (Record tab)

## Context

Church engineers record the board's multitrack over the M32/X32 card (X-USB, X-LIVE, DN32). The
console already knows what each card channel carries, but Sound Buddy showed console names only in
the Console and Mixer panels. Live strips, Session tracks and Record tab tracks stayed "Ch 17" or needed
typing by hand.

Card channel N is not always channel strip N. The console patches the card in blocks of 8
(`/config/routing/CARD`), and each block can carry:

- local, AES50 or card inputs;
- the console's outputs 1-16, whose sources `/outputs/main/NN` assigns (Main L/R, a bus, a matrix, a
  channel's direct out);
- P16 or aux outputs;
- firmware 4's user-out slots (`UOUT`), each of which `/config/userrout/out` points at any of the above.

Channel strips name their input by a source slot (`/ch/NN/config`'s last token), and the IN bank
(or PLAY bank) maps that slot to an input, sometimes through a user-in slot (`UIN`,
`/config/userrout/in`). The product owner's rig is user-routed: card 1–30 carry strips 1–30, and
card 31/32 carry Main L/R.

## Decision

1. **A pure resolver in `packages/console`** (`card-channel-map.ts`, `resolveCardChannelMap`) reads
   plain-text node lines (a `.scn` capture or a live `/node` walk). For each card output 1–32 it
   returns `{ cardChannel, label, kind, stripIndex?, resolution }`. It follows the chain
   card block → (user-out slot →) input or console output → the channel strip whose source slot that
   input feeds, or the output's source. It matches inputs by identity (the physical input, or the
   user-in slot when its value is unknown). Two readers of the same unread `UIN` slot therefore still
   match each other.
2. **Fallback: card N = strip N, marked `assumed`.** Some chains can't be followed: an unknown token,
   a missing node, an out-of-range enum value, or `UOUT` without `/config/userrout/out`. For those the
   resolver says card N carries strip N and sets `resolution: 'assumed'`. It never guesses silently.
   The UI shows routed names with a solid mark and assumed ones with a hollow mark, and a tooltip says
   which is which.
3. **Enum provenance is written in the code.** Verified against the real M32R capture
   (`capture-2026-08-16.scn`): line shapes, token spellings, the channel source token, and Main L/R
   on outputs 1/2. Taken from Maillot's *Unofficial X32/M32 OSC Remote Protocol*, as re-published in
   open-source scene tools: the input, user-out and output-source enums, the aux bank rules, and the
   `AUX/CR` and `AUX/TB` tokens. Inferred: the slot order of the whole-node `/config/userrout/*`
   reply. A real-desk read of a user-routed scene should confirm the inferred and reference-only parts.
4. **One new read-only IPC, `read-console-card-map`.** It is thin and validates the IP. The handler
   delegates to `console-card-map.ts`, which asserts consent and sends only `/node`. It reads the 96
   nodes the resolver needs, plus the two optional `/config/userrout` nodes, which firmware older than
   4 does not answer. A `.scn` capture holds no `/config/userrout`, so a capture alone resolves `UOUT`
   blocks as assumed. The ADR-0075 gate test lists the new channel and scans the new module for write
   vocabulary and for any address other than `/node`. No write path was added.
5. **The renderer fills labels without overwriting a typed one.** Once a console's identity has
   answered, the app reads the map once for that console. Blank strip labels are then filled
   automatically, but only when the capture device is the console's own card (X32/M32/X-USB/X-LIVE/
   DN32). A typed label is left alone. A label the app wrote itself (`StripConfig.labelFrom`) is
   refreshed when the routing changes, and a hand edit clears that mark. The explicit **Name from
   console** action re-reads the routing and names every strip it can. Live strips and Session tracks
   share `channelConfig`, so one action covers both. The Record tab's tracks (ADR-0170) follow the
   same rule: a default "Ch N" name is filled automatically, a typed name only by that tab's own
   **Name from console** button, and a track keeps its mark only while it still carries the name the
   app wrote. A Main L/R pair shows as one stereo label, `Main L/R`.

## Consequences

Positive: the owner's rig names itself on connect, the resolver is testable with no network, and an
uncertain name is visibly uncertain instead of quietly wrong.

Negative: the reference-only enum ranges may be wrong for an untested firmware. If so, the result is
an assumed or wrong label, never a console write. The read takes ~98 sequential `/node` round trips,
well under a second at the measured ~250 queries/s. Console-filled labels are saved like typed ones,
so after a restart with no console connected they look typed, and the automatic fill won't change
them until the user runs Name from console.
