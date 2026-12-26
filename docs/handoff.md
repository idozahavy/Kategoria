# Handoff

State of the work in this repo. Open tasks also live in [TODO.md](../TODO.md).

## 2026-12-26: phones-join reliability, scoring bugs, connection analytics

Asked for: fix all connection issues and bugs, suggest improvements, and make sure connection problems show up in analytics.

**Done, not deployed**

- Scoring ties, word matching, extra rounds, save failures.
- Phones-join: a dropped phone keeps its seat, reconnects by itself for 10 minutes and loses no words or votes; a reloaded host gets its lobby or game back; a round never waits forever for a phone that is gone; the lobby holds 20 seats.
- Analytics: connection failures and recoveries, one `game_start` and one `game_finish` per game. The events are listed in the README.
- `tools/room-faults.mjs` reproduces each failure in real Chrome.

**Next**

1. Deploy (needs Ido's go-ahead), then `node tools/room-faults.mjs --base https://kategoria.pages.dev/`, which adds the TURN relay check.
2. Play one game with a real iPhone and a real Android phone.
3. T-001, Ido's stamp: 3 mockups are drawn; build only the one Ido picks.

**Decided**

- The host page is the only judge of who is away: 20 s without a link takes a phone out of the round's and the vote's count, 5 minutes frees its lobby seat.
- At time-up the round waits 3 s for the last words, up to 15 s for a phone that is reconnecting, and up to 40 s after a host reload.
- Older phones ignore message fields they don't know, so a host and a phone on different builds can still play.

**Known and left as is**

- Real phones and Safari were never tested; all timings come from desktop Chrome.
- The free public PeerJS server is a single point of failure for opening and joining rooms.
- Finished saves are never deleted (deleting player data needs Ido's OK).
- A phone's own back gesture goes Home without asking; its seat is kept.
- A host that reloads in the lobby has to redo setup steps 2 and 3.
- Start is allowed even when every phone is away.
