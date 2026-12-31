# One week on a small relay

Medians from five runs per version on macOS arm64 with Node 24.13.0. The baseline was
`b1c6855d49`. Each run started a new process with an empty, disposable home. The numbers
include the simulated clients and their clock. They cannot predict a hosting bill.

| Measurement                                          |    Before |     After |
| ---------------------------------------------------- | --------: | --------: |
| Memory at rest, RSS                                  | 278.3 MiB | 257.8 MiB |
| Peak RSS                                             | 359.8 MiB | 274.7 MiB |
| CPU per quiet hour                                   |   72.6 ms |   38.3 ms |
| CPU for the 10,000 active minutes                    |   31.75 s |   15.16 s |
| Database after checkpoint                            | 28.64 MiB | 28.81 MiB |
| SQLite row changes per message                       |     9.002 |     7.000 |
| Restart with the week's data, up to opening the port |    395 ms |    393 ms |

Memory varied considerably. Resting RSS ranged from 255–353 MiB before and 257–261 MiB
after. Peaks ranged from 281–417 and 273–316 MiB. The more repeatable differences were
in live heap (37.7 to 35.5 MiB) and array buffers (6.17 to 2.17 MiB). Restart times
overlapped too. There was no clear startup speedup.

## Method

1. Use `startReplay` in `apps/relay/test/core/hub-harness.ts` with the real hub, encrypted
   SQLite store and file store. Connect one Mac, a phone and a browser with distinct
   device IDs. Use the harness sign-in, signed messages and simulated sockets. Leave
   notification subscriptions and outside feeds empty. Request six 1 MiB scripts twice
   each through `fileResponse`.
2. Rotate through 40 threads. Each minute for 10,000 minutes, send a 100-character
   message from the phone, acknowledge delivery and consumption, mark it delivered
   and seen, and send a 400-character reply from the Mac. Attach 300 distinct 64 KiB
   text files spread across the week. Leave the last 80 minutes quiet.
3. Advance the clock in five-second steps, answer pings, send a health report every
   minute and yield the event loop each step. Include the stall monitor. Discard the
   socket transcript after each step. Measure user plus system CPU with
   `process.cpuUsage()` over the first 60 quiet minutes. The accelerated clock excludes
   real network traffic, operating system wakeups and wall-clock waiting.
4. Sum changes in SQLite's `total_changes()` around each message pair and divide by
   20,000. This counts changed rows including trigger effects. It excludes file saves
   and heartbeats and cannot measure physical writes. Check for 40,001 stored events,
   10,000 seen receipts, 300 files, an empty outbox and a clean `quick_check`.
   Measure `relay.sqlite` after `wal_checkpoint(TRUNCATE)`. Files and backups are separate.
5. Run with `--expose-gc`. Collect twice before sampling resting `process.memoryUsage()`
   at week's end. Read peak RSS from `process.resourceUsage().maxRSS`. Separately,
   alternate the production builds for 11 starts each, using a fresh copy of each
   build's populated home. Measure from process start to the call to `listen`. The
   sandbox blocked socket binding, so the timing ends before the first connection.

## What changed

- Store each encrypted event in one insert. Check the assigned number inside the
  transaction, including after a restore. The migration only adds indexes, so the
  version before still opens the database.
- The two indexes added 172 KiB. On the populated copies, the waiting list stopped
  scanning and sorting all receipts. The unread count scanned only counting rows.
  For a device at sequence 20,001, collecting changed receipts went from 5,004 SQL
  statements to one, with identical results.
- Reuse frequent statements, read each health report once per check and skip empty
  integration queues. The fast retry timer runs only while a connected Mac needs it.
  Keep connection checks, the stall monitor and the IDs that prevent duplicate replies.
- Limit cached web files to 2 MiB. Load the feed parser and browser notification sender
  on demand. Skip badge counting for replies without a destination.
- Only expired daily upload counters gained a cleanup rule. Keep a counter if its file
  is still inside the daily window. Message and file retention stayed the same.
