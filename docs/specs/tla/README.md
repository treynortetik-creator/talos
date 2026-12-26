# Session handover

This finite model follows the TypeScript supervisor on a host with a usable pane and an independent bridge. Main and one dedicated thread can each run on the pane or the SDK. A configuration change selects the next engine. The old process can finish its turn and exit while its supervisor still holds the session.

## Run TLC

Use Java and the [TLA+ tools v1.7.4 jar](https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar). From this directory, run one configuration at a time. For example:

```sh
java -XX:+UseParallelGC -cp /path/to/tla2tools.jar tlc2.TLC \
  -workers 1 -metadir /tmp/talos-tlc -config ownership.cfg Handover.tla
```

Replace `ownership.cfg` with a filename below. TLC uses breadth-first search. Three configurations deliberately return a nonzero exit status and print a shortest counterexample. The reported steps exclude the initial state.

| Configuration    | Checked                                                   | TLC 2.19 result                                       |
| ---------------- | --------------------------------------------------------- | ----------------------------------------------------- |
| ownership.cfg    | Both sessions, controls, no payload                       | OneOwner held in 10,528 states                        |
| main-control.cfg | Main, controls, one message                               | OneOwner and NoLoss held in 3,760 states              |
| thread.cfg       | One dedicated thread switching both ways, two message IDs | OneOwner, NoDuplicate and NoLoss held in 2,790 states |
| stop.cfg         | Main, local controls and a signed phone tap in transit    | OwnerStopStands held in 752 states                    |
| main.cfg         | Main switching with one message                           | NoDuplicate failed in 7 steps                         |
| fallback.cfg     | One thread message falling back to Main                   | NoDuplicate failed in 7 steps                         |
| loss.cfg         | The same fallback with recovery failures                  | NoLoss failed in 9 steps                              |

## What the model covers

`NoLoss` checks that every accepted ID has reached a consumer or still has a pending delivery path. It allows an owner to keep Main stopped indefinitely. The checks abstract process IDs and conversation UUIDs to stable session keys, elapsed time to deadline observations, and one successful worker read or pane replay to one action. They cover well-formed owner text and the router restart points shown below. They assume successful handoff-file writes and process-exit observations. Native Mac supervision, transport loss during a tool response, stale holds after host death, same-timestamp controls, and eventual scheduling are outside these bounds.

## Shortest counterexamples

The table's results are the model's; the code has moved on since:

- **Owner Stop (fixed).** A Start counts from its signed time, so one signed before the Stop took effect is stale. The model leaves out clock error: [phone-clock.ts](../../../apps/bridge/src/phone-clock.ts) says how that is handled and what stays open.
- **SDK to pane (`main.cfg`).** Fixed in the code, not yet in the model: neither the pane nor a restarted SDK Main gets an owner's message an earlier session was handed and never acknowledged; the owner is asked instead (`main-inbound.ts`).
- **Fallback duplicate (`fallback.cfg`).** Fixed in the code, not yet in the model: a hand-over cut while Main was being given an owner's message is not sent again, and the owner is asked instead (`router/handover-retry.ts`).
- **Fallback loss (`loss.cfg`).** Fixed in the code, not yet in the model: a hand-over of an owner's message that fails is tried again until Main has it (`router/handover-retry.ts`).
