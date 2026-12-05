import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// How many tmux processes the thread-session supervisor starts in one tick, counted by a wrapper that logs every argv
/// (`PaneLaunchEnvTests.loggingShim`). Each launch costs CPU and an antivirus scan, so a steady state of idle sessions must
/// cost as little as it can. The numbers are the measured targets in docs/FOLLOWUPS.md, "Mac app: tmux spawns".
extension Rig {
  func subcommands(_ log: String, from: Int) -> [String] { TmuxSpawnLog.subcommands(log, from: from) }
  func logLength(_ log: String) -> Int { TmuxSpawnLog.length(log) }
}

enum TmuxSpawnLog {
  /// The tmux subcommands (`display-message`, `capture-pane`, ...) a shim logged from line `from` on: `-L <socket> -f <conf> <subcommand> ...`.
  static func subcommands(_ log: String, from: Int) -> [String] {
    let text = (try? String(contentsOfFile: log, encoding: .utf8)) ?? ""
    let lines = text.split(separator: "\n", omittingEmptySubsequences: true).map { $0.components(separatedBy: "\u{1f}") }
    return lines.dropFirst(from).compactMap { $0.count > 4 ? $0[4] : nil }
  }
  static func length(_ log: String) -> Int {
    ((try? String(contentsOfFile: log, encoding: .utf8)) ?? "").split(separator: "\n", omittingEmptySubsequences: true).count
  }
}

extension WorkerRig {
  func subcommands(_ log: String, from: Int) -> [String] { TmuxSpawnLog.subcommands(log, from: from) }
  func logLength(_ log: String) -> Int { TmuxSpawnLog.length(log) }
}

@Suite("Mac app: tmux spawns per tick", .serialized, .enabled(if: Rig.hasTmux))
struct TmuxSpawnCountTests {
  static let ids = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"]

  /// `count` live idle thread sessions, the awake clock the test's, ticked only by the test. Returns the rig, the clock and the shim's
  /// argv log, with the shim already in place and the log empty.
  func idleRig(_ count: Int = 6) throws -> (r: WorkerRig, clock: SkewClock, log: String) {
    let r = try WorkerRig(threads: Array(Self.ids.prefix(count)), maxLive: 6)  // 6 is the most a thread config can hold: six live sessions are AT the cap, so every quiet one is asked about its owner
    let clock = SkewClock()
    r.makeManager(awake: clock.read)
    r.mgr.tune { $0.tick = 3600 }
    r.mgr.startTicking()
    for id in Self.ids.prefix(count) { try r.wake(id, action: "resume", ids: []) }
    let all = { Self.ids.prefix(count).allSatisfy { r.state($0) == "live" } }
    #expect(r.wait(60) { r.mgr.tickOnce(); return all() }, "every session live: \(Self.ids.prefix(count).map { "\($0)=\(r.state($0) ?? "-")" })")
    usleep(2_500_000)  // past the busy window and the second tmux rounds an activity time to
    for _ in 0..<3 { clock.jump(1); r.mgr.tickOnce() }
    let s = try PaneLaunchEnvTests.loggingShim(root: r.root)
    r.mgr.tune { $0.tmux = s.shim }
    return (r, clock, s.argvLog)
  }

  /// The subcommands of each of `ticks` ticks, a second of the awake clock apart.
  func profile(_ r: WorkerRig, _ clock: SkewClock, _ log: String, ticks: Int = 10) -> [[String]] {
    var out: [[String]] = []
    for _ in 0..<ticks {
      clock.jump(1)
      let before = r.logLength(log)
      r.mgr.tickOnce()
      out.append(r.subcommands(log, from: before))
    }
    // the measured numbers, for the commit message: the busiest tick and the sum of a kind over all of them
    let kinds = Set(out.flatMap { $0 }).sorted()
    print("SPAWNS per tick (max of \(ticks)): \(out.map(\.count).max() ?? 0); by kind (mean): " + kinds.map { k in "\(k)=\(Double(out.map { Self.count($0, k) }.reduce(0, +)) / Double(ticks))" }.joined(separator: " "))
    return out
  }

  static func count(_ names: [String], _ sub: String) -> Int { names.filter { $0 == sub }.count }

  /// No read is made twice in a tick. Each live session costs its pane read, its screen and (at the cap) its clients, once.
  @Test func eachLiveSessionCostsOnePaneReadOneScreenAndOneClientsReadPerTick() throws {
    let (r, clock, log) = try idleRig()
    defer { r.teardown() }
    let n = Self.ids.count
    let ticks = profile(r, clock, log)
    for (k, t) in ticks.enumerated() {
      #expect(t.count <= 3 * n, "tick \(k): \(t.count) tmux launches for \(n) idle sessions: \(t)")
      #expect(Self.count(t, "display-message") <= n, "tick \(k): the pane is read more than once: \(t)")
      #expect(Self.count(t, "capture-pane") <= n, "tick \(k): the screen is read more than once: \(t)")
      #expect(Self.count(t, "list-clients") <= n, "tick \(k): the clients are read more than once: \(t)")
    }
  }

  /// Main: the supervisor's tick and the tmux host's own 1 s poll both used to read the screen, so Main cost two captures a second. One
  /// capture serves both. A 6 s window of an idle Main at the product's own intervals (tick 1 s, host poll 1 s).
  @Test func mainCostsOneScreenReadPerTickNotTwo() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let s = try PaneLaunchEnvTests.loggingShim(root: r.root)
    r.tmuxBin = s.shim
    r.hostPollInterval = 1
    r.timings.tick = 1
    r.makeSupervisor()
    try coldStartConfirmed(r)
    usleep(1_500_000)
    let before = r.logLength(s.argvLog)
    let window = 6.0
    usleep(UInt32(window * 1_000_000))
    let names = r.subcommands(s.argvLog, from: before)
    let captures = Self.count(names, "capture-pane")
    #expect(captures <= Int(window) + 2, "\(captures) screen reads in \(Int(window)) s of ticks 1 s apart: \(names)")
  }

  /// One `list-panes -a` reads every session's pane. No session is asked about one by one (`display-message`, `has-session`).
  @Test func onePaneTableReadsEverySessionInATick() throws {
    let (r, clock, log) = try idleRig()
    defer { r.teardown() }
    let n = Self.ids.count
    for (k, t) in profile(r, clock, log).enumerated() {
      #expect(Self.count(t, "list-panes") == 1, "tick \(k): \(t)")
      #expect(Self.count(t, "display-message") == 0, "tick \(k): a pane is still read by itself: \(t)")
      #expect(Self.count(t, "has-session") == 0, "tick \(k): a session is still asked about by itself: \(t)")
      #expect(t.count <= 1 + 2 * n, "tick \(k): \(t.count) tmux launches for \(n) idle sessions: \(t)")
    }
  }

  /// The one read failing (tmux refusing it, as an overloaded server does) says nothing about any session: none is stopped, restarted or
  /// started, and when tmux answers again the sessions are as they were.
  @Test func aFailedPaneTableMakesEverySessionUnknownAndNothingIsStoppedOrStarted() throws {
    let r = try WorkerRig(threads: ["alpha", "bravo", "charlie"], maxLive: 6)
    defer { r.teardown() }
    let clock = SkewClock()
    r.makeManager(awake: clock.read)
    r.mgr.tune {
      $0.tick = 3600
      $0.tmux = (try? r.faultShim()) ?? $0.tmux
    }
    r.mgr.startTicking()
    let ids = ["alpha", "bravo", "charlie"]
    for id in ids { try r.wake(id, action: "resume", ids: []) }
    #expect(r.wait(60) { r.mgr.tickOnce(); return ids.allSatisfy { r.state($0) == "live" } })
    usleep(1_500_000)
    let pids = ids.map { r.entry($0)?.pane_pid ?? 0 }
    #expect(pids.allSatisfy { $0 > 1 })
    let starts = r.starts.count
    try r.fault("display-message", "hold")  // the shim answers a refused `list-panes` like a refused `display-message`: the pane read
    for _ in 0..<4 {
      clock.jump(1)
      r.mgr.tickOnce()
      #expect(ids.allSatisfy { r.state($0) == "live" }, "a session changed state on a read that failed: \(ids.map { r.state($0) ?? "-" })")
    }
    #expect(r.starts.count == starts, "a session was started on a read that failed")
    #expect(pids.allSatisfy { ProcessInspect.groupAlive($0) }, "a session was stopped on a read that failed")
    #expect(!r.allEvents.contains { if case .parked = $0 { return true } else { return false } })
    r.clearFault("display-message")
    clock.jump(1)
    r.mgr.tickOnce()
    #expect(ids.map { r.entry($0)?.pane_pid ?? 0 } == pids, "the sessions were not as they were when tmux answered again")
    #expect(ids.allSatisfy { r.state($0) == "live" })
  }

  /// One `list-clients` tells who is attached to every session, and only when something needs it: at the cap, where a quiet
  /// session is only ever chosen to stop when nobody is at it. Below the cap nothing asks.
  @Test func oneClientTableAnswersForEverySessionAndOnlyAtTheCap() throws {
    let (r, clock, log) = try idleRig()
    defer { r.teardown() }
    let n = Self.ids.count
    for (k, t) in profile(r, clock, log).enumerated() {
      #expect(Self.count(t, "list-clients") == 1, "tick \(k): \(t)")
      #expect(t.count <= 2 + n, "tick \(k): \(t.count) tmux launches for \(n) idle sessions: \(t)")
    }
  }

  @Test func nothingAsksWhoIsAttachedWhileASlotIsFree() throws {
    let (r, clock, log) = try idleRig(3)
    defer { r.teardown() }
    for (k, t) in profile(r, clock, log).enumerated() {
      #expect(Self.count(t, "list-clients") == 0, "tick \(k): \(t)")
    }
  }

  /// A pane that printed nothing since the last read shows the same screen: no read of it, until the safety read. Six idle
  /// sessions, ten ticks a second of the awake clock apart.
  @Test func aQuietPaneCostsNoScreenReadUntilTheSafetyRead() throws {
    let (r, clock, log) = try idleRig()
    defer { r.teardown() }
    r.mgr.tune { $0.screenRecheck = 60 }
    for (k, t) in profile(r, clock, log).enumerated() {
      #expect(Self.count(t, "capture-pane") == 0, "tick \(k): a quiet pane's screen was read again: \(t)")
      #expect(t.count <= 2, "tick \(k): \(t.count) tmux launches for 6 idle sessions: \(t)")
    }
    // the safety read: the awake clock is the test's, so a minute passes at once
    clock.jump(61)
    let before = r.logLength(log)
    r.mgr.tickOnce()
    let t = r.subcommands(log, from: before)
    #expect(Self.count(t, "capture-pane") == Self.ids.count, "the safety read after a minute: \(t)")
    clock.jump(1)
    let again = r.logLength(log)
    r.mgr.tickOnce()
    #expect(Self.count(r.subcommands(log, from: again), "capture-pane") == 0, "the safety read was followed by another at once")
  }

  /// A pane that printed since the last read is read on the next tick, and no other is.
  @Test func aPaneThatPrintedIsReadOnTheNextTickAndNoOtherIs() throws {
    let (r, clock, log) = try idleRig()
    defer { r.teardown() }
    r.mgr.tune { $0.screenRecheck = 600 }
    _ = profile(r, clock, log, ticks: 2)
    let before = r.logLength(log)
    // the pane's own tty echoes what is typed: output, so tmux's activity time moves
    _ = r.tmuxCmd(["send-keys", "-t", "=t-alpha:", "-l", "x"])
    usleep(1_200_000)
    clock.jump(1)
    r.mgr.tickOnce()
    let t = r.subcommands(log, from: before)
    #expect(Self.count(t, "capture-pane") >= 1, "the pane that printed was not read: \(t)")
    #expect(Self.count(t, "capture-pane") <= 1, "a pane that printed nothing was read: \(t)")
  }

  /// Never a key on a screen that was not read just now: the key guard reads the pane live, with its colours, right before the key, however
  /// quiet the pane was and however long ago the screen was last read.
  @Test func aKeySendAlwaysReadsTheScreenLiveFirst() throws {
    let (r, clock, log) = try idleRig(1)
    defer { r.teardown() }
    r.mgr.tune { $0.screenRecheck = 600 }
    for (k, t) in profile(r, clock, log, ticks: 3).enumerated() {
      #expect(Self.count(t, "capture-pane") == 0, "control, tick \(k): the screen is read although the pane is quiet: \(t)")
    }
    try r.wake("alpha")  // a pointer is owed to the live session: Talos types its line
    #expect(r.wait(30) { clock.jump(1); r.mgr.tickOnce(); return r.typedLines.count >= 1 }, "the pointer was never typed: \(r.typedLines) \(r.why("alpha"))")
    let text = (try? String(contentsOfFile: log, encoding: .utf8)) ?? ""
    let lines = text.split(separator: "\n", omittingEmptySubsequences: true).map { $0.components(separatedBy: "\u{1f}") }
    let sends = lines.indices.filter { lines[$0].contains("if-shell") || lines[$0].contains("send-keys") }
    #expect(!sends.isEmpty, "no key reached tmux: \(lines.count) launches")
    for i in sends {
      #expect(i > 0 && lines[i - 1].contains("capture-pane") && lines[i - 1].contains("-e"), "a key was sent with no live read of the screen right before it: \(lines[max(0, i - 2)...i].map { $0.dropFirst(4).joined(separator: " ") })")
    }
  }
}
