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
