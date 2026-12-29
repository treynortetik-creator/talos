import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1827: a Mac whose agents are always working took no update, because the automatic path waited for every thread to be idle at once, gave
/// up after 2 hours and waited again. Now the owner is told, the agents get `AutoUpdate.graceWindow` to finish their turns, and then the update
/// installs and restarts them. Fakes only: the rig's signed file feed, a fake clock (`r.clock`, 30 s a look) and the look the test sets.
@Suite("Update: a grace window, then it installs even if agents are working")
struct GraceUpdateTests {
  typealias Rig = AutoUpdaterTests.Rig
  static let alpha = "thread alpha busy"
  static let beta = "thread beta busy"
  static let tick = 30.0

  static func ready(_ r: Rig, hooks: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil) throws -> AutoUpdater {
    try r.publish()
    let u = r.updater(realSwap: true, hooks: hooks)
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    return u
  }

  static func step(_ r: Rig, _ u: AutoUpdater) { AutoUpdaterCheckNowTests.step(r, u) }

  /// The background helper's own registry (`sdk-workers.json`), as the runner writes it: state `busy` is a thread in a turn.
  static func writeSdkWorkers(_ r: Rig, _ states: [String: String], background: Set<String> = []) throws {
    let threads = Dictionary(
      uniqueKeysWithValues: states.map { id, state in (id, ["state": state, "sdk_background": background.contains(id) ? ["sort the photos"] : []] as [String: Any]) })
    let d = try JSONSerialization.data(withJSONObject: ["v": 1, "threads": threads], options: [.sortedKeys])
    try d.write(to: URL(fileURLWithPath: SdkHandoff.workersPath(talosHome: r.home)))
  }
  static func restartedPath(_ r: Rig) -> String { r.home + "/auto-update/update-restarted.json" }
  static func markerPath(_ r: Rig) -> String { r.home + "/auto-update/update-interrupted.json" }

  /// Steps until the swap is spawned (at most `max` looks); the awake clock of the first look that was not quiet, and of the swap.
  static func run(_ r: Rig, _ u: AutoUpdater, max: Int = 60) -> (warned: Double?, swapped: Double?) {
    var warned: Double?
    for _ in 0..<max {
      step(r, u)
      if warned == nil, r.posts.get().contains(AutoUpdate.graceLine("1.5.0")) { warned = r.clock.get() }
      if !r.spawns.get().isEmpty { return (warned, r.clock.get()) }
    }
    return (warned, nil)
  }

  @Test func busyWarningEndsAtThreeAwakeMinutes() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    let u = try Self.ready(r)
    let (warned, swapped) = Self.run(r, u)
    let elapsed = try #require(swapped) - (try #require(warned))
    #expect(elapsed == 180)
    #expect(r.posts.get() == [AutoUpdate.graceLine("1.5.0")])
  }

  /// What the restart cuts off is saved first (the list the bridge's resend path reads), and each thread the swap really restarts, a thread in a
  /// turn in the background helper (sdk-workers.json `busy`), is told once afterwards. A thread on the Mac's own panes is not restarted by the
  /// swap, so it gets no line even though the look called it busy.
  @Test func eachBusyThreadIsSavedBeforeTheRestartAndTheOnesTheSwapCutAreTold_ExactlyOnce_AfterIt() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    try Self.writeSdkWorkers(r, ["alpha": "busy", "gamma": "busy", "delta": "live", "night": "live"], background: ["night"])  // alpha is in the look as well; beta is a Mac pane
    #expect(SdkWorkers.withBackgroundWork(talosHome: r.home) == ["night"], "between two turns, with work running: the look waits for it")
    let u = try Self.ready(r)
    let (_, swapped) = Self.run(r, u)
    #expect(swapped != nil, "\(u.status)\n\(r.audit())")
    let raw = try String(contentsOfFile: Self.markerPath(r), encoding: .utf8)
    let o = try #require(try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
    #expect((o["threads"] as? [String])?.sorted() == ["alpha", "beta"], "saved before anything restarted: \(raw)")
    let list = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: Self.restartedPath(r)))) as? [String: Any])
    #expect((list["threads"] as? [String]) == ["alpha", "gamma", "night"], "the registry's threads that lose work, not the look's: \(list)")
    #expect(list["from"] as? String == "1.4.0" && list["version"] as? String == "1.5.0" && list["attempt"] is String)
    let told = AutoUpdaterTests.Box<[String]>([])
    let next = r.runNewApp(healthy: true, hooks: { h in h.postToThread = { id, text in told.edit { $0.append(id + "|" + text) }; return true } })
    next.tick()
    next.tick()
    let line = AutoUpdate.restartedLine("1.5.0")
    #expect(line == "Updated to 1.5.0, your agent restarted.")
    #expect(told.get().sorted() == ["alpha|" + line, "gamma|" + line, "night|" + line], "each restarted thread once, however many looks: \(told.get())")
    #expect(r.posts.get().contains { $0.contains("\u{201C}night\u{201D}") && !$0.contains("gamma") }, "the main chat names it: \(r.posts.get())")
    #expect(!FileManager.default.fileExists(atPath: Self.restartedPath(r)), "the record goes once every line went")
  }

  /// Only the owner's own hands hold it past the window.
  @Test func theOwnersKeysStillHoldItPastTheWindow() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, "main keys"])
    let u = try Self.ready(r)
    for _ in 0..<20 { Self.step(r, u) }  // 10 minutes
    #expect(r.spawns.get().isEmpty && r.head() == r.a, "typing holds: \(u.status)")
    r.busy.set([Self.alpha])  // the owner stopped typing
    #expect(Self.run(r, u, max: 6).swapped != nil, "\(u.status)\n\(r.audit())")
  }
  // MARK: #1827, Dante's CLI Main: the new app after a swap that left the old Main pane and the helper running

  /// The sequence on a Mac with Main in a tmux pane: the old version's Main is alive (old bridge on old code), the helper is stale, a thread is busy.
  /// The swap runs; the new app finds its pending update and, in its own ticks, restarts Main onto the release and the helper onto the release,
  /// and writes the health file only once the bridge is the new one. Fake Main/helper, the real health proof and the real pending record.
  @Test func theNewAppRestartsAnOldMainAndAStaleHelperAndReportsHealthWithinTheBudget() throws {
    let r = try Rig()
    r.bridgeCommit.set(String(r.a.prefix(7)))
    r.busy.set([Self.alpha])
    _ = Self.run(r, try Self.ready(r))
    let mainRestarted = AutoUpdaterTests.Box(false)
    let events = AutoUpdaterTests.Box<[String]>([])
    let calls = AutoUpdaterTests.Box(0)
    let hooks: @Sendable (inout AutoUpdater.Hooks) -> Void = { h in
      h.restartMainForUpdate = { commit in
        events.edit { $0.append("main:" + String(commit.prefix(7))) }
        mainRestarted.set(true)  // adopted and restarted through its own stop and start: the new bridge is up
      }
      h.restartHelperOnto = { commit in
        events.edit { $0.append("helper:" + String(commit.prefix(7))) }
        return .started
      }
      h.healthyAfterUpdate = { commit, since in
        calls.edit { $0 += 1 }
        guard mainRestarted.get() else { return false }
        let prior = AutoUpdate.priorProof(FileManager.default.contents(atPath: r.home + "/auto-update/pending.json"), commit: commit)
        let now = Date()
        let b = BridgeStatus.decode(
          Data(
            (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(since + 5))","updated_at":"\#(ISOTime.string(now.timeIntervalSince1970 - 2))","bridge_commit":"\#(String(commit.prefix(7)))"}"#).utf8))
        return AutoUpdate.healthyAfterUpdate(
          mainRunning: true, bridge: b, now: now, pidAlive: { $0 == 4242 }, commit: commit, since: Date(timeIntervalSince1970: since), bridgeUnderMain: true,
          bridgeWasOnTarget: prior.bridge, helperWasOnTarget: prior.helper)
      }
    }
    let t0 = Date()
    _ = r.runNewApp(healthy: true, hooks: hooks)
    #expect(events.get().first == "main:" + String(r.b.prefix(7)), "Main first: \(events.get())")
    #expect(events.get().contains("helper:" + String(r.b.prefix(7))), "the helper is restarted onto the release: \(events.get())")
    #expect(Date().timeIntervalSince(t0) < 120, "well inside the swap's 300 s wait")
    #expect(!r.log().contains("--rollback") && r.head() == r.b)
  }
}
