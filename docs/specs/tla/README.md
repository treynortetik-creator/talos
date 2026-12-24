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

## What the variables measure

- `SessionOwnership.tla` tracks live processes and engine holds separately. Main serializes the switch and waits for the old host to stop. Completing the switch arms the next launch. An applied Stop cancels it. For a thread, the old engine proves exit and gives up the saved session and owed pointer. The other engine checks the hold before launch. A launch represents a successful start or resume request. A thread park can end at the next wake. The persistent owner Stop marker belongs to Main. See [MainRuntime](../../../apps/bridge/src/supervisor/main-runtime.ts), [thread switch](../../../apps/bridge/src/worker-lifecycle/switch.ts) and [SDK runner](../../../apps/bridge/src/sdk-thread/runner.ts).
- `wantStop` records owner intent independently of the implementation marker. Stop takes effect when applied. A subsequent owner Start is counted when issued. The phone tap, receipt, single control-file slot and application are separate steps. Agent Start checks the standing marker. The model starts after device verification and models one fresh signed tap at a time. See [phone recovery](../../../apps/bridge/src/agent-recover.ts), [control publication](../../../apps/bridge/src/supervisor/control-file.ts) and [claim and apply](../../../apps/bridge/src/supervisor/cli.ts).
- `Handover.tla` counts receipt of a payload by stable ID at the SDK inbox read or pane channel. Counts saturate at two. Thread pointers coalesce while the route rows survive. A switch hold and the following cold grace defer the deadline. A late Main claim writes an intent before emitting. SDK Main acknowledges a batch after reading it. Pane takeover can replay a claimed row. See [deadline](../../../apps/bridge/src/router/switch-hold.ts), [router](../../../apps/bridge/src/router/router.ts), [thread inbox](../../../apps/bridge/src/tools/read-inbound.ts) and [Main inbox](../../../apps/bridge/src/main-inbound.ts).

`NoLoss` checks that every accepted ID has reached a consumer or still has a pending delivery path. It allows an owner to keep Main stopped indefinitely. The checks abstract process IDs and conversation UUIDs to stable session keys, elapsed time to deadline observations, and one successful worker read or pane replay to one action. They cover well-formed owner text and the router restart points shown below. They assume successful handoff-file writes and process-exit observations. Native Mac supervision, transport loss during a tool response, stale holds after host death, same-timestamp controls, and eventual scheduling are outside these bounds.

## Shortest counterexamples

Each issue includes the failing Bun test run against `8ca25b0681508963e05645411377ebd5672faf2a`.

- **Owner Stop (fixed).** Queue local Stop → tap phone Start → apply Stop → receive delayed Start → publish → apply Start. The local stop marker was cleared without a Start issued after the stop took effect. The tap and local publication could also occur in the opposite order. A Start now counts from its signed time, so one signed before the Stop took effect is stale. The model leaves out clock error: [phone-clock.ts](../../../apps/bridge/src/phone-clock.ts) says how that is handled and what stays open. [#720](https://github.com/treynortetik-creator/talos-app/issues/720)
- **SDK to pane.** Request pane → enqueue → SDK reads → SDK exits → release hold → launch pane → pane replays the unacknowledged row. Both consumers receive the same ID. Fixed in the code, not yet in the model: neither the pane nor a restarted SDK Main gets an owner's message an earlier session was handed and never acknowledged; the owner is asked instead (`main-inbound.ts`). [#721](https://github.com/treynortetik-creator/talos-app/issues/721)
- **Fallback duplicate.** Enqueue → deadline → claim for Main → emit → restart with the intent still present → retry → emit again. Fixed in the code, not yet in the model: a hand-over cut while Main was being given an owner's message is not sent again, and the owner is asked instead (`router/handover-retry.ts`). [#722](https://github.com/treynortetik-creator/talos-app/issues/722)
- **Fallback loss.** Enqueue → deadline → claim for Main → restart → failed emit → restart → failed emit → restart → failed emit. The third failure retires the intent and asks the owner to resend. The original has no automatic delivery path. [#723](https://github.com/treynortetik-creator/talos-app/issues/723)
