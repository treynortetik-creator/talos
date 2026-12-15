import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// With every slot taken, a start waiting for one asks each slot holder "busy?" on its own, with no look at its screen. A holder that only
/// repaints its status line every second (no turn, no key) must read as idle there too, or the waiting start is held for ever.
/// Private tmux and the fake claude only.
@Suite("A repainting status line does not hold a slot", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerBusySlotsTests {
  @Test func anIdleThreadThatOnlyRepaintsItsStatusLineIsParkedForAWaitingStart() throws {
    let r = try WorkerRig(threads: ["aa", "bb"], maxLive: 1, scenario: "review-worker.sh", extraEnv: ["FAKE_RV_STATUS": "1"])
    defer { r.teardown() }
    r.manager(busyWindow: 3)  // longer than the repaint gap (1 s): the repaint alone keeps it inside the window
    r.mgr.startTicking()
    try r.wake("aa")
    #expect(r.wait(8) { r.up("aa") }, "\(r.why("aa"))")
    #expect(r.wait(8) { r.typedLines.count == 1 }, "the pointer never went in: \(r.why("aa"))")
    #expect(r.paneKeepsRepainting(for: 2.5, "aa"), "precondition: tmux sees the pane move every second")
    // The slot holder asked by itself, on every beat of a waiting start, at any moment between two ticks: a repaint it happens to catch is
    // no turn. Whatever the phase of the repaints, it reads as quiet once the pointer's own output is past the busy window, and stays
    // quiet through several more repaints. How soon the first quiet read comes is the machine's speed, so only that wait is stretched.
    let busy = { r.mgr.queue.sync { r.mgr.isBusy("aa", now: Date().timeIntervalSince1970) } }
    let quiet = waitUntil(timeout: 3 + 4 * waitScale, poll: 0.23, exact: true, observe: busy) { !$0 }
    #expect(quiet.ok, "a status line repaint kept the slot holder busy: \(quiet)")
    var reads: [Bool] = []
    let until = Date().addingTimeInterval(4)
    while Date() < until {
      reads.append(busy())
      usleep(230_000)
    }
    #expect(!reads.isEmpty && reads.allSatisfy { !$0 }, "a status line repaint made the quiet slot holder busy again: \(reads)")
    try r.wake("bb")
    #expect(r.wait(40) { r.up("bb") }, "the start stayed held behind a status line: bb \(r.why("bb")), aa \(r.why("aa"))")
    #expect(r.state("aa") == "parked", "aa: \(r.why("aa"))")
  }

  /// A repaint that lands after the tick has read the pane's output time and before it captures the screen is on the screen the tick
  /// keeps, so its output time must be held as a repaint too. Paired with the older time it read first, the next read takes the
  /// repaint's own time for new output and renews busy. The shim makes that landing certain: it repaints the status row after
  /// answering the tick's pane read, and the fake draws nothing by itself.
  @Test func aRepaintCaughtBetweenTheOutputReadAndTheScreenReadIsStillARepaint() throws {
    let r = try WorkerRig(scenario: "review-worker.sh")
    defer { r.teardown() }
    let shim = try r.repaintShim()
    r.manager(tmux: shim, busyWindow: 2)
    let busy = { r.mgr.queue.sync { r.mgr.isBusy("trip", now: Date().timeIntervalSince1970) } }
    try r.wake("trip")
    #expect(r.wait(10) { r.mgr.tickOnce(); return r.up("trip") && r.typedLines.count == 1 }, "\(r.why("trip"))")
    #expect(r.wait(10) { r.mgr.tickOnce(); return !busy() }, "control: the pointer's output ages out of the busy window")
    let before = r.screenWithoutStatusRow()
    try "".write(toFile: r.root + "/repaint", atomically: true, encoding: .utf8)
    r.ticksPass(1)
    #expect(FileManager.default.fileExists(atPath: r.root + "/repainted"), "control: the shim never saw a repaint land in the tick")
    #expect(r.screenWithoutStatusRow() == before, "control: the repaint changed more than the status row")
    #expect(!busy(), "a repaint read late was taken for new output: \(r.why("trip"))")
    r.ticksPass(1)
    #expect(!busy(), "a repaint read late was taken for new output by the next tick: \(r.why("trip"))")
  }
}

extension WorkerRig {
  /// tmux, except that once `<root>/repaint` exists, the next read of a pane's state is answered and then the status row is repainted
  /// (on the pane's own tty, as the fake's repaint loop draws it) until tmux's output time has moved. `<root>/repainted` says it did.
  func repaintShim() throws -> String {
    let p = root + "/tmux-repaint"
    try """
    #!/bin/bash
    t='\(Rig.tmuxPath!)'
    d='\(root)'
    case "$*" in
      *'#{pane_dead}'*)
        out=$("$t" "$@"); s=$?
        printf '%s\\n' "$out"
        if [ $s -eq 0 ] && [ -f "$d/repaint" ]; then
          rm -f "$d/repaint"
          target="${@: -2:1}"
          was=$(printf '%s' "$out" | cut -d'|' -f5)
          tty=$("$t" "$1" "$2" "$3" "$4" display-message -p -t "$target" '#{pane_tty}')
          for n in $(seq 1 50); do
            printf '\\0337\\033[6;1H\\033[2K  Talos: Sonnet 5 | 7d: %d%%\\0338' "$n" > "$tty"
            sleep 0.1
            now=$("$t" "$1" "$2" "$3" "$4" display-message -p -t "$target" '#{window_activity}')
            if [ "$now" != "$was" ]; then touch "$d/repainted"; break; fi
          done
        fi
        exit $s ;;
    esac
    exec "$t" "$@"
    """.write(toFile: p, atomically: true, encoding: .utf8)
    chmod(p, 0o755)
    return p
  }
}
