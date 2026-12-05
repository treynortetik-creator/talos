import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// Re-review of PR #68 at 0b5c05c: what the fix round missed or broke. Private tmux (`talos-test-…`) and the fake claude
/// only. Tests named FINDING fail until the finding is fixed; the others are controls.
private let scenario = "review-worker.sh"

extension WorkerRig {
  var faultDir: String { root + "/faults" }

  /// The real tmux, except that a verb with a file in `faults/` fails the way an overloaded server does: stderr, exit 1,
  /// no timeout. File content: `once` (one failure), `hold` (until removed), `slow` (once, after 0.4 s). The verb `-e` is the
  /// `capture-pane` that reads the colours (the plain one is `capture-pane`). `afterEnter` (for a verb that is read, not sent): once a
  /// pointer's Enter has gone through, the verb waits, writing `blocked`, until its file is removed: a tick held where it stands.
  func faultShim() throws -> String {
    try FileManager.default.createDirectory(atPath: faultDir, withIntermediateDirectories: true)
    let p = root + "/tmux-fault"
    try """
    #!/bin/bash
    d='\(faultDir)'
    for a in "$@"; do
      # the pane read is one `list-panes -a` for every session now: a fault of the pane read (or a one-time refusal of `has-session`, which
      # the look used to ask first) is a fault of it
      if [ "$a" = list-panes ]; then
        if [ -f "$d/has-session" ] && [ "$(cat "$d/has-session")" = once ]; then a=has-session; else a=display-message; fi
      fi
      case "$a" in send-keys\\ *\\ Enter | send-keys\\ *\\ Enter\\ *) a=Enter ;; esac  # the pointer's Enter is the send of an if-shell: one string
      [ "$a" = Enter ] && touch "$d/entered"  # never reset: `afterEnter` is for a test with one pointer's Enter
      case "$a" in
        display-message|has-session|capture-pane|list-clients|Enter|-e)
          if [ -f "$d/$a" ]; then
            m=$(cat "$d/$a")
            if [ "$m" = afterEnter ]; then
              if [ -f "$d/entered" ]; then touch "$d/blocked"; while [ -f "$d/$a" ]; do sleep 0.05; done; fi
              continue
            fi
            # lagLater: the first two calls answer at once (the start's, and the first look at a prompt's check of who is typing), every later
            # one only after 4 s, as a loaded machine's tmux answers late
            if [ "$m" = lagLater ]; then
              echo x >> "$d/$a.calls"
              [ "$(wc -l < "$d/$a.calls")" -le 2 ] || sleep 4
              continue
            fi
            # swallow: the send reports it went (as the pane's if-shell does) and nothing reaches the pane; each one is counted
            if [ "$m" = swallow ]; then echo x >> "$d/$a.swallowed"; echo talos-sent; exit 0; fi
            [ "$m" = hold ] || rm -f "$d/$a"
            [ "$m" = slow ] && sleep 0.4
            echo "error connecting to the socket (Resource temporarily unavailable)" >&2
            exit 1
          fi ;;
      esac
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: p, atomically: true, encoding: .utf8)
    chmod(p, 0o755)
    return p
  }

  func fault(_ verb: String, _ mode: String = "once") throws {
    try mode.write(toFile: faultDir + "/" + verb, atomically: true, encoding: .utf8)
  }

  func clearFault(_ verb: String) { unlink(faultDir + "/" + verb) }

  /// How many sends of `verb` the shim swallowed (`fault(verb, "swallow")`).
  func swallowed(_ verb: String) -> Int { lines(faultDir + "/" + verb + ".swallowed").count }

  /// A live worker, then the app gone: tmux and the worker stay, `workers.json` stays. `pointerTyped`: not until the first pointer
  /// is in too (it waits for Claude's input box, which can be drawn after the worker is live). An owed pointer is in `workers.json` and
  /// survives the app (PointerOwedTests); these tests are about something else, and want exactly one line typed before the app goes.
  /// The waits here are upper bounds on a start, not what a test is about: a start is a tmux session, the fake's shell and its ready
  /// file, and with the whole suite running beside it that has taken longer than the 8 s these used to allow (the manager's own ready
  /// timeout included, which then failed the start). They end the moment the worker is up, so a quiet machine waits no longer. A
  /// worker that never came up throws here, as what it is, and is never handed on as pid 0 for a later check to misread as "killed".
  func liveWorkerThenAppGone(_ id: String = "trip", tmux: String? = nil, pointerTyped: Bool = false) throws -> Int32 {
    manager(tmux: tmux, readyTimeout: 60)
    mgr.startTicking()
    try wake(id)
    #expect(wait(60) { up(id) }, "the worker never came up: \(why(id))")
    #expect(wait(15) { (fileOnDisk?.threads[id]?.pane_pid ?? 0) > 1 }, "the worker's pid never reached workers.json: \(why(id))")
    if pointerTyped {
      #expect(wait(30) { typedLines.count == 1 }, "the first pointer was never typed: \(why(id))")
      // the fake logs the line as the Enter lands, the manager writes the file at the end of that tick: wait for the file too, or the
      // copy that comes back finds the pointer still owed
      let settled = waitUntil(timeout: 15, observe: { fileOnDisk?.threads[id]?.pointer_owed_until }) { $0 == nil }
      #expect(settled.ok, "the typed pointer is still owed in workers.json: \(settled)")
    }
    let pid = fileOnDisk?.threads[id]?.pane_pid ?? 0
    mgr.detach()
    try #require(pid > 1 && ProcessInspect.groupAlive(pid), "no live worker to go on with: pid \(pid), \(why(id))")
    return pid
  }

  /// The app died between `new-session` and its first write: a live pane the file calls parked.
  func fileSaysParked(_ id: String = "trip") throws {
    var f = try #require(fileOnDisk)
    f.threads[id]?.state = "parked"
    f.threads[id]?.pane_pid = 0
    try f.encoded().write(to: URL(fileURLWithPath: talosHome + "/workers.json"))
  }

  func paneAlive(_ id: String = "trip") -> Bool {
    let out = tmuxCmd(["display-message", "-p", "-t", "=t-\(id):", "#{pane_dead}"])
    return out.ok && out.out.trimmingCharacters(in: .whitespacesAndNewlines) == "0"
  }
}

@Suite("Review OC3 R2 two copies", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3R2Copies {
  /// `stopAll` has no lock check and always calls `writeFile`. A passive copy has an empty table, so "Quit and stop" on it
  /// replaces the running copy's workers.json with no threads until the next heartbeat. Header line 14: "writes nothing".
  @Test func FINDING_aPassiveCopyQuittingWritesNothing() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.manager()
    let a = r.mgr!
    try r.wake("trip")
    #expect(r.wait(8) { a.tickOnce(); return r.up("trip") })
    a.tickOnce()
    usleep(600_000)
    a.tickOnce()
    let before = try #require(r.fileOnDisk)
    #expect((before.threads["trip"]?.pane_pid ?? 0) > 1)
    let b = r.manager(install: false)
    defer { b.detach() }
    b.tickOnce()
    #expect(!b.isActive, "the rig holds the lock")
    b.stopAll()
    #expect(r.fileOnDisk == before, "a passive copy wrote workers.json")
  }

  /// Control: when the running copy goes away, the passive one adopts the live worker without restarting it.
  @Test func aPassiveCopyTakesOverWithoutARestart() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.manager()
    let a = r.mgr!
    a.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    #expect(r.wait(3) { (r.fileOnDisk?.threads["trip"]?.pane_pid ?? 0) > 1 })
    let pid = try #require(r.fileOnDisk?.threads["trip"]?.pane_pid)
    let b = r.manager(install: false)
    defer { b.detach() }
    b.startTicking()
    usleep(500_000)
    #expect(!b.isActive)
    a.detach()
    #expect(r.wait(3) { b.isActive })
    #expect(r.wait(3) { ["live", "busy"].contains(b.snapshot().threads["trip"]?.state ?? "") })
    #expect(b.ownedGroups.contains(pid))
    #expect(r.lines(r.log).count == 1, "no restart")
  }
}

@Suite("Review OC3 R2 quit", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3R2Quit {
  /// `stopThenQuit` calls `stopAll`, then waits up to 15 s for main to stop, with the worker tick still running. A message in
  /// that window starts a worker that outlives the app: the exact thing the comment on the call says can't happen.
  @Test func FINDING_nothingStartsAfterQuitAndStop() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    r.manager()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    r.mgr.stopAll()
    #expect(r.wait(5) { r.state("trip") == "parked" }, "\(r.why("trip"))")  // the snapshot publishes at the end of the tick that emitted .parked
    try r.wake("trip")
    usleep(1_500_000)
    #expect(r.state("trip") == "parked", "\(String(describing: r.state("trip"))) after Quit and stop")
    #expect(r.lines(r.log).count == 1, "\(r.lines(r.log).count) starts")
  }

  /// `stopNow` leaves `heldSince`: the slot it just freed lets `retryHeld` start the held thread during the quit.
  @Test func FINDING_aHeldWakeDoesNotStartAfterQuitAndStop() throws {
    let r = try WorkerRig(threads: ["aa", "bb"], maxLive: 1, scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "aa"])
    defer { r.teardown() }
    r.manager(busyWindow: 2.5)
    r.mgr.startTicking()
    try r.wake("aa")
    #expect(r.wait(8) { r.state("aa") == "busy" })
    try r.wake("bb")
    usleep(600_000)
    r.mgr.stopAll()
    usleep(1_200_000)
    #expect(!r.up("bb") && r.state("bb") != "starting", "\(String(describing: r.state("bb"))) after Quit and stop")
  }
}

@Suite("Review OC3 R2 failed reads", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3R2FailedReads {
  /// `pane` calls a failed `has-session` "gone" unless it timed out, so a read failure with any other shape (the socket
  /// refusing under load, `Process.run` throwing at the file limit: status 127, every worker at once) is a crash, and the
  /// fix round made that path SIGKILL the group. The two reads fail together for the same reason.
  @Test func FINDING_aFailedHasSessionDoesNotKillALiveWorker() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let pid = try #require(r.entry("trip")?.pane_pid)
    try r.fault("has-session")
    try r.fault("display-message")
    usleep(1_000_000)
    #expect(ProcessInspect.groupAlive(pid), "two failed reads killed a live worker")
    #expect(r.up("trip"), "\(String(describing: r.state("trip")))")
  }

  /// `isBusy` answers false when it can't read, so a turn in progress is a cap victim: SIGTERM mid-turn on a failed read.
  @Test func FINDING_aFailedBusyReadNeverMakesACapVictim() throws {
    let r = try WorkerRig(threads: ["aa", "bb"], maxLive: 1, scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "aa"])
    defer { r.teardown() }
    let sig = r.root + "/signals"
    r.env["FAKE_RV_SIGLOG"] = sig
    let shim = try r.faultShim()
    r.manager(tmux: shim, busyWindow: 2.5)
    r.mgr.startTicking()
    try r.wake("aa")
    #expect(r.wait(8) { r.state("aa") == "busy" })
    try r.fault("display-message", "hold")
    try r.wake("bb")
    usleep(1_000_000)
    r.clearFault("display-message")
    #expect(r.lines(sig).isEmpty, "SIGTERM mid-turn: \(r.lines(sig))")
  }

  /// `adopt` reads a failed read as "gone": the live worker is marked parked and never owned, and `adopted` stays true, so
  /// it never gets another look. No idle park, outside the cap, off the takeover whitelist. Restart and Start fresh then hit
  /// "already running", so the app has no way back.
  @Test func FINDING_aFailedReadDuringAdoptKeepsTheWorker() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    let pid = try r.liveWorkerThenAppGone(tmux: shim)
    r.manager(tmux: shim)
    try r.fault("display-message")
    r.mgr.tickOnce()
    r.mgr.tickOnce()
    #expect(ProcessInspect.groupAlive(pid))
    #expect(r.up("trip"), "\(String(describing: r.state("trip"))) with the worker running")
    #expect(r.mgr.ownedGroups.contains(pid), "a running worker nobody owns")
    try r.wakeFile("trip", action: "restart", reason: "control")
    r.mgr.tickOnce()
    #expect(r.state("trip") != "failed", "\(String(describing: r.entry("trip")?.error))")
  }

  /// `start` calls a failed read straight after `new-session` "exited at once": failed, nobody owns it, and it runs on.
  @Test func FINDING_aFailedReadRightAfterStartLeavesNoUnownedWorker() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    try r.fault("display-message", "slow")
    try r.wake("trip")
    r.mgr.tickOnce()
    usleep(300_000)
    let unowned = r.state("trip") == "failed" && r.paneAlive()
    #expect(!unowned, "marked failed, still running, unowned: \(String(describing: r.entry("trip")?.error))")
  }

  /// `old == nil` means the read failed, not that the pane is dead (WorkerManager.swift:481), and the next line is
  /// kill-session. Reachable when the file doesn't know about a running worker (the app died before its first write).
  @Test func FINDING_aFailedReadNeverKillsASessionThatIsRunning() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    // The first pointer is in before the app goes. A pointer still owed then is in workers.json (PointerOwedTests), so the copy that
    // comes back starts the worker for it at its first tick, with the reads still working, and stops the thread's own running worker
    // to do so, on purpose (WorkerStraySessionTests). That made this test a race: on a busy machine the app often went first, and
    // the control below found the worker gone before any read had failed.
    let pid = try r.liveWorkerThenAppGone(tmux: shim, pointerTyped: true)
    try r.fileSaysParked()
    #expect(r.fileOnDisk?.threads["trip"]?.pointer_owed_until == nil, "control: nothing is owed when the app goes")
    r.manager(tmux: shim)
    r.firstTick()
    // every read fails (held): a read that does work finds the thread's own worker and replaces it on purpose (WorkerStraySessionTests)
    try r.fault("display-message", "hold")
    #expect(ProcessInspect.groupAlive(pid), "control: the worker is running when the failing reads begin")
    try r.wake("trip")
    // The tick is synchronous, and a stop inside it waits for the group to go before it returns (`stopNow`), so what the ticks did is
    // settled when they return: three of them, each taking the wake's start as far as the failing read, instead of one and a pause.
    for _ in 0..<3 { r.mgr.tickOnce() }
    #expect(ProcessInspect.groupAlive(pid), "kill-session on a live worker over a failed read")
    // The test's own `has-session` is a tmux client with a 5 s limit, which a loaded machine can run out: one that did not answer is
    // asked again. A killed session never answers yes, so the poll cannot turn a kill into a pass; it only stops a slow answer reading
    // as one.
    let session = waitUntil(timeout: 15, observe: { r.tmuxCmd(["has-session", "-t", "=t-trip"]) }) { $0.ok }
    #expect(session.ok, "the session itself was killed: \(session)")
    #expect(ProcessInspect.groupAlive(pid), "the worker went after the ticks")
  }

  /// A failed `capture-pane` reads as an empty screen, an empty screen is `.none`, and `.none` may be typed at: the text and
  /// an Enter go into whatever dialog is up. A worker's Enter answers the highlighted option. The 10 s typing guard fails
  /// open the same way (`clientActivity`, by reading).
  @Test func FINDING_aFailedScreenReadNeverTypesThePointer() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let flag = r.root + "/dialog"
    r.env["FAKE_RV_DIALOG"] = flag
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.typedLines.count == 1 })
    FileManager.default.createFile(atPath: flag, contents: nil)
    usleep(700_000)
    try r.wake("trip")
    usleep(800_000)
    #expect(r.typedLines.count == 1, "control: held while the dialog is up")
    try r.fault("capture-pane", "hold")
    usleep(800_000)
    r.clearFault("capture-pane")
    #expect(r.typedLines.count == 1, "typed into a dialog after one failed read")
  }

  /// `sendEnter`'s result is dropped and `pendingPointer` cleared: the line sits unsubmitted in the input, the message waits
  /// for the hub's deadline, and the next pointer lands on the end of the same line.
  @Test func FINDING_aFailedEnterIsRetried() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let shim = try r.faultShim()
    r.manager(tmux: shim)
    try r.fault("Enter")
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(5) { r.typedLines.count == 1 }, "the pointer was never submitted")
  }
}

@Suite("Review OC3 R2 stopping", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3R2Stopping {
  /// Restart and Start fresh now queue in `afterPark` while the turn runs. `exited` never looks at it, so a worker that dies
  /// in `stopping` drops the owner's tap.
  @Test(arguments: ["restart", "fresh"])
  func FINDING_aControlQueuedOnAStoppingWorkerRunsIfItDies(action: String) throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "trip"])
    defer { r.teardown() }
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    r.manager(busyWindow: 2.5)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.state("trip") == "busy" })
    let pid = try #require(r.entry("trip")?.pane_pid)
    try r.wakeFile("trip", action: action, reason: "control")
    #expect(r.wait(3) { r.state("trip") == "stopping" })
    kill(pid, SIGKILL)
    #expect(r.wait(6) { r.up("trip") }, "\(action) was dropped: \(String(describing: r.state("trip")))")
    #expect(r.lines(r.log).count == 2, "\(r.lines(r.log).count) starts")
  }

  /// And the dropped tap stays armed: `start` doesn't clear `afterPark`, so the next ordinary park runs a stale `fresh`,
  /// moves the session id to previous_ids and starts a new conversation with nobody asking.
  @Test func FINDING_aFreshLeftOverFromACrashNeverDropsALaterSession() throws {
    let r = try WorkerRig(scenario: scenario, extraEnv: ["FAKE_RV_NOISE": "trip"])
    defer { r.teardown() }
    r.env["FAKE_RV_QUIET"] = r.root + "/quiet"
    r.manager(busyWindow: 2.5)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.state("trip") == "busy" })
    let pid = try #require(r.entry("trip")?.pane_pid)
    try r.wakeFile("trip", action: "fresh", reason: "control")
    #expect(r.wait(3) { r.state("trip") == "stopping" })
    FileManager.default.createFile(atPath: r.root + "/quiet", contents: nil)
    kill(pid, SIGKILL)
    #expect(r.wait(6) { r.state("trip") == "parked" || r.up("trip") })
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let id = r.entry("trip")?.session_id
    let starts = r.lines(r.log).count
    try r.wakeFile("trip", action: "park", reason: "control")
    #expect(r.wait(8) { r.state("trip") == "parked" }, "an ordinary park")
    usleep(500_000)
    #expect(r.entry("trip")?.session_id == id, "the session id changed on an ordinary park")
    #expect(r.lines(r.log).count == starts, "a worker started with nobody asking")
  }
}

@Suite("Review OC3 R2 cap", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3R2Cap {
  /// `enforceCap` counts `parking` workers toward the excess but can only pick from the rest. Claude takes more than one
  /// tick to exit, so each tick picks another idle worker until none is left: lowering 3 → 2 parks all three.
  @Test func FINDING_aLoweredCapParksOnlyTheExcess() throws {
    let r = try WorkerRig(threads: ["aa", "bb", "cc"], maxLive: 3, scenario: scenario, extraEnv: ["FAKE_RV_IGNORE_TERM": "1"])
    defer { r.teardown() }
    r.manager(parkGrace: 3)
    r.firstTick()
    // The ticks are driven here, one call each, so what is checked is a number of ticks and not a stretch of time.
    let all = ["aa", "bb", "cc"]
    func leaving() -> Int { r.mgr.snapshot().threads.values.filter { ["parking", "parked"].contains($0.state) }.count }
    for t in all { try r.wake(t) }
    #expect(r.wait(10) { r.mgr.tickOnce(); return all.allSatisfy(r.up) })
    #expect(r.wait(10) { r.mgr.tickOnce(); return all.allSatisfy { r.state($0) == "live" } }, "all three idle, so any may be picked")
    try r.writeConfig(maxLive: 2, threads: [("aa", nil), ("bb", nil), ("cc", nil)])
    #expect(r.wait(10) { r.mgr.tickOnce(); return leaving() >= 1 }, "the lowered cap took effect")
    // The worker that is leaving ignores SIGTERM, so it takes more than one tick to go. Each of these ticks used to pick
    // another idle worker, until none was left.
    for tick in 1...10 {
      r.mgr.tickOnce()
      let snapshot = r.mgr.snapshot().threads
      #expect(leaving() == 1, "\(leaving()) of 3 left at max_live 2, tick \(tick): \(snapshot.mapValues(\.state))")
    }
  }
}

@Suite("Review OC3 R2 relaunch", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3R2Relaunch {
  /// `lastSettings` starts as `.off`, so the "keep the last good settings" fix doesn't hold for the first read after a
  /// launch: an unreadable config parks every adopted worker.
  @Test func FINDING_anUnreadableConfigAtLaunchKeepsAdoptedWorkers() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    _ = try r.liveWorkerThenAppGone()
    try "{ half a file".write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    r.manager()
    for _ in 0..<3 {
      r.mgr.tickOnce()
      usleep(100_000)
    }
    #expect(r.up("trip"), "\(String(describing: r.state("trip")))")
  }

  /// launch.sh is the whole login environment. The "already running" refusal returns without removing it. (The thread's own worker
  /// under the name is stopped and replaced, WorkerStraySessionTests; a session that is not a worker is what still refuses the start.)
  @Test func FINDING_aRefusedStartLeavesNoLaunchScript() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    #expect(r.tmuxCmd(["new-session", "-d", "-s", "t-trip", "--", "/bin/sleep", "60"]).ok)
    r.manager()
    r.firstTick()
    try r.wake("trip")
    r.mgr.tickOnce()
    #expect(r.state("trip") == "failed")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/workers/trip/launch.sh"), "the login env is still on disk")
  }
}

@Suite("Review OC3 R2 children", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3R2Children {
  /// "A crash clears the group" is true, and Claude Code's tool processes aren't in the group: a Bash tool shell is its own
  /// group with no tty (OBSERVED: this reviewer's shell, pgid = its own pid, tty `??`, parent claude in another group). So a
  /// tool still running when a worker crashes keeps going, and the next message resumes a new turn beside it.
  @Test func FINDING_aToolProcessThatLeftTheGroupDoesNotOutliveACrash() throws {
    let r = try WorkerRig(scenario: scenario)
    defer { r.teardown() }
    let file = r.root + "/tool"
    r.env["FAKE_RV_SETSID_CHILD"] = file
    r.manager()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    defer { r.killLeftovers(file + ".trip") }
    let pid = try #require(r.entry("trip")?.pane_pid)
    let tool = try #require(r.lines(file + ".trip").first.flatMap { Int32($0) })
    // the pointer typed first: a crash with one still owed starts the worker again to deliver it (the same tick that parks it), so
    // "parked" would never be seen
    #expect(r.wait(10) { r.typedLines.count == 1 }, "\(r.typedLines)")
    #expect(kill(tool, 0) == 0, "control: the tool is running")
    #expect(getpgid(tool) != pid, "control: it left the group")
    kill(pid, SIGKILL)
    #expect(r.wait(15) {
      r.allEvents.contains {
        if case .parked(let thread, _) = $0 { return thread == "trip" }
        return false
      }
    })
    #expect(r.wait(5) { r.state("trip") == "parked" }, "\(r.why("trip"))")  // the snapshot publishes at the end of the tick that emitted .parked
    usleep(500_000)
    // Known issue, not fixed: R15 is an owner call (a tool that left the group needs a new way to find it and a new kind of
    // kill), see the PR. The assertion stands: this goes red the day the behaviour changes, so it gets a real decision.
    withKnownIssue("R15: owner call") {
      #expect(kill(tool, 0) != 0, "the crashed worker's tool is still running")
    }
  }
}
