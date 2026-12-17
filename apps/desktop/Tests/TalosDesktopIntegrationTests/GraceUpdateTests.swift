import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1827: a Mac whose agents are always working took no update, because the automatic path waited for every thread to be idle at once, gave
/// up after 2 hours and waited again. Now the owner is told, the agents get `AutoUpdate.graceWindow` to finish their turns, and then the update
/// installs and restarts them. Fakes only: the rig's signed file feed, a fake clock (`r.clock`, 30 s a look) and the look the test sets.
@Suite("Update: a grace window, then it installs even if agents are working", .serialized)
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
  static func writeSdkWorkers(_ r: Rig, _ states: [String: String]) throws {
    let threads = states.mapValues { ["state": $0] }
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

  @Test func graceWindowIsBetweenTwoAndFiveMinutes() {
    #expect(AutoUpdate.graceWindow >= 120 && AutoUpdate.graceWindow <= 300)
  }

  /// The done-when: two threads that are never idle, the release installs within the window plus one look, never before the window is over,
  /// the owner is warned once, and the old give-up and wait-again loop never runs.
  @Test func twoAlwaysBusyThreadsTakeTheReleaseWithinTheGraceWindowPlusOneLook() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    let u = try Self.ready(r)
    var warned: Double?
    var movedEarly = false
    var swapped: Double?
    for _ in 0..<60 where swapped == nil {
      Self.step(r, u)
      if warned == nil, r.posts.get().contains(AutoUpdate.graceLine("1.5.0")) { warned = r.clock.get() }
      if let w = warned, r.clock.get() - w < AutoUpdate.graceWindow, r.head() != r.a || !r.spawns.get().isEmpty { movedEarly = true }
      if !r.spawns.get().isEmpty { swapped = r.clock.get() }
    }
    let w = try #require(warned, "the owner was warned: \(r.posts.get())")
    let s = try #require(swapped, "it installed: \(u.status)\n\(r.audit())")
    #expect(!movedEarly, "nothing moved before the window was over")
    #expect(s - w >= AutoUpdate.graceWindow, "never before the window ends: \(s - w)")
    #expect(s - w <= AutoUpdate.graceWindow + Self.tick + Self.tick, "within the window plus one look (and the look that prepares): \(s - w)")
    #expect(s - 1000 <= 3600, "well inside the hour the owner asked for")
    #expect(r.posts.get().filter { $0 == AutoUpdate.graceLine("1.5.0") }.count == 1, "warned once: \(r.posts.get())")
    #expect(!r.audit().contains("gave_up_waiting"), "no give-up and wait-again loop: \(r.audit())")
    #expect(r.audit().contains("grace_over"))
  }

  /// What the restart cuts off is saved first (the list the bridge's resend path reads), and each thread the swap really restarts, a thread in a
  /// turn in the background helper (sdk-workers.json `busy`), is told once afterwards. A thread on the Mac's own panes is not restarted by the
  /// swap, so it gets no line even though the look called it busy.
  @Test func eachBusyThreadIsSavedBeforeTheRestartAndTheOnesTheSwapCutAreTold_ExactlyOnce_AfterIt() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    try Self.writeSdkWorkers(r, ["alpha": "busy", "gamma": "busy", "delta": "live"])  // alpha is in the look as well; beta is a Mac pane
    let u = try Self.ready(r)
    let (_, swapped) = Self.run(r, u)
    #expect(swapped != nil, "\(u.status)\n\(r.audit())")
    let raw = try String(contentsOfFile: Self.markerPath(r), encoding: .utf8)
    let o = try #require(try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
    #expect((o["threads"] as? [String])?.sorted() == ["alpha", "beta"], "saved before anything restarted: \(raw)")
    let list = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: Self.restartedPath(r)))) as? [String: Any])
    #expect((list["threads"] as? [String]) == ["alpha", "gamma"], "the registry's busy threads, not the look's: \(list)")
    #expect(list["from"] as? String == "1.4.0" && list["version"] as? String == "1.5.0" && list["attempt"] is String)
    let told = AutoUpdaterTests.Box<[String]>([])
    let next = r.runNewApp(healthy: true, hooks: { h in h.postToThread = { id, text in told.edit { $0.append(id + "|" + text) }; return true } })
    next.tick()
    next.tick()
    let line = AutoUpdate.restartedLine("1.5.0")
    #expect(line == "Updated to 1.5.0, your agent restarted.")
    #expect(told.get().sorted() == ["alpha|" + line, "gamma|" + line], "each restarted thread once, however many looks: \(told.get())")
    #expect(!FileManager.default.fileExists(atPath: Self.restartedPath(r)), "the record goes once every line went")
  }

  /// No thread in a turn in the helper: no list, and no line for a Mac pane that the look called busy.
  @Test func aMacPaneThreadBusyAtTheSwapGetsNoRestartedLine() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    try Self.writeSdkWorkers(r, ["alpha": "live"])
    let u = try Self.ready(r)
    _ = Self.run(r, u)
    #expect(!FileManager.default.fileExists(atPath: Self.restartedPath(r)))
  }

  /// A line that failed is kept and tried once more at the next settle; then the record goes either way.
  @Test func aLineThatFailedIsKeptAndTriedOnceMore() throws {
    let r = try Rig()
    r.busy.set([Self.alpha])
    try Self.writeSdkWorkers(r, ["alpha": "busy", "gamma": "busy"])
    let u = try Self.ready(r)
    _ = Self.run(r, u)
    let told = AutoUpdaterTests.Box<[String]>([])
    let gammaUp = AutoUpdaterTests.Box(false)
    let hook: @Sendable (inout AutoUpdater.Hooks) -> Void = { h in
      h.postToThread = { id, _ in
        if id == "gamma", !gammaUp.get() { return false }
        told.edit { $0.append(id) }
        return true
      }
    }
    let next = r.runNewApp(healthy: true, hooks: hook)
    next.tick()
    #expect(told.get() == ["alpha"], "gamma could not be told yet")
    let list = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: Self.restartedPath(r)))) as? [String: Any])
    #expect(list["threads"] as? [String] == ["gamma"], "only the failed one is kept: \(list)")
    // the next settle (the next launch of the app: a new updater on the same folder)
    gammaUp.set(true)
    let again = r.updater(version: "1.5.0", hooks: hook)
    again.tick()
    #expect(told.get() == ["alpha", "gamma"], "\(told.get())")
    #expect(!FileManager.default.fileExists(atPath: Self.restartedPath(r)))
  }

  /// Tied to this attempt: a list for another version, or written by another app version, tells nobody; a rolled-back attempt leaves none.
  @Test func aListThatIsNotThisAttemptsTellsNoThread() throws {
    let r = try Rig()
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    let told = AutoUpdaterTests.Box<[String]>([])
    let u = r.updater(version: "1.5.0", hooks: { h in h.postToThread = { id, _ in told.edit { $0.append(id) }; return true } })
    for (version, from) in [("1.4.9", "1.4.0"), ("1.5.0", "1.3.0")] {
      let body = #"{"v":1,"version":"\#(version)","from":"\#(from)","attempt":"x","threads":["alpha"],"tries":0}"#
      try Data(body.utf8).write(to: URL(fileURLWithPath: Self.restartedPath(r)))
      u.queue.sync { u.settleRestartedThreads(version: "1.5.0", from: "1.4.0") }
      #expect(told.get().isEmpty, "\(version) from \(from)")
    }
  }

  @Test func aRolledBackUpdateLeavesNoListForALaterInstall() throws {
    let r = try Rig()
    r.busy.set([Self.alpha])
    try Self.writeSdkWorkers(r, ["alpha": "busy"])
    let u = try Self.ready(r)
    _ = Self.run(r, u)
    #expect(FileManager.default.fileExists(atPath: Self.restartedPath(r)), "control: written for the swap")
    let told = AutoUpdaterTests.Box<[String]>([])
    _ = r.runNewApp(healthy: false, hooks: { h in h.postToThread = { id, _ in told.edit { $0.append(id) }; return true } })
    #expect(!FileManager.default.fileExists(atPath: Self.restartedPath(r)), "the health gate put the old app back: nothing was restarted for good")
    #expect(told.get().isEmpty)
  }

  @Test func aSwapThatCouldNotBeSpawnedLeavesNoList() throws {
    let r = try Rig()
    r.busy.set([Self.alpha])
    try Self.writeSdkWorkers(r, ["alpha": "busy"])
    try r.publish()
    let u = r.updater(realSwap: true, hooks: { $0.spawn = { _, _, _ in nil } })
    u.tick()
    for _ in 0..<12 { Self.step(r, u) }
    #expect(!FileManager.default.fileExists(atPath: Self.restartedPath(r)), "\(r.audit())")
  }

  /// R1-2: the app is not in a state to swap. Three cycles: one line, tries that back off, and nothing prepared in between.
  @Test func aGateThatKeepsFailingSaysItOnceBacksOffAndNeverPreparesOrWarns() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    r.healthyNow.set(false)
    let u = try Self.ready(r)
    var attempts: [Double] = []
    for _ in 0..<(6 * 3600 / 30) {  // six hours of looks
      let before = r.audit().components(separatedBy: "postponed").count
      Self.step(r, u)
      if r.audit().components(separatedBy: "postponed").count != before { attempts.append(r.clock.get()) }
    }
    let gaps = zip(attempts.dropFirst(), attempts).map { $0 - $1 }
    #expect(attempts.count >= 3 && attempts.count <= 6, "backed off: \(attempts)")
    #expect(gaps.first ?? 0 >= 1790 && gaps.dropFirst().first ?? 0 >= 3590, "the wait doubles: \(gaps)")
    #expect(r.posts.get() == [AutoUpdate.gateLine("1.5.0", notHealthy: true)], "told once, no grace line, no notice: \(r.posts.get())")
    #expect(r.head() == r.a && !r.log().contains("pnpm") && r.spawns.get().isEmpty, "nothing was prepared: \(r.audit())")
    #expect(!r.audit().contains("auto_update prepared") && !r.audit().contains("auto_update restore"))
    #expect(MacWords.forbiddenWords(in: AutoUpdate.gateLine("1.5.0", notHealthy: true)).isEmpty)
    #expect(MacWords.forbiddenWords(in: AutoUpdate.gateLine("1.5.0", notHealthy: false)).isEmpty)
    #expect(MacWords.forbiddenWords(in: AutoUpdate.graceLine("1.5.0")).isEmpty)
    // and it recovers: once the app is healthy it goes through the window as usual
    r.healthyNow.set(true)
    var swapped = false
    for _ in 0..<(8 * 3600 / 30) where !swapped {
      Self.step(r, u)
      swapped = !r.spawns.get().isEmpty
    }
    #expect(swapped, "\(u.status)\n\(r.audit())")
  }

  /// Main that could not come back from a restart is the other gate: the same.
  @Test func aMainThatCouldNotRestartIsTheSameGate() throws {
    let r = try Rig()
    r.busy.set([Self.alpha])
    r.mainCanRestart.set(false)
    let u = try Self.ready(r)
    for _ in 0..<240 { Self.step(r, u) }
    #expect(r.posts.get() == [AutoUpdate.gateLine("1.5.0", notHealthy: false)], "\(r.posts.get())")
    #expect(r.head() == r.a && r.spawns.get().isEmpty && !r.log().contains("pnpm"))
  }

  /// All threads idle before the window ends: it goes early, with no second notice, and nobody is forced.
  @Test func aThreadThatEndsItsTurnInsideTheWindowLetsTheUpdateGoEarly() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    let u = try Self.ready(r)
    Self.step(r, u)
    let warned = r.clock.get()  // the first look that was not quiet begins the window
    #expect(r.posts.get().contains(AutoUpdate.graceLine("1.5.0")))
    r.busy.set([Self.beta])  // alpha finished its turn
    Self.step(r, u)
    r.busy.set([])  // and beta finished its own: every agent is idle, inside the window
    var swapped: Double?
    for _ in 0..<10 where swapped == nil {
      Self.step(r, u)
      if !r.spawns.get().isEmpty { swapped = r.clock.get() }
    }
    let s = try #require(swapped, "\(u.status)\n\(r.audit())")
    #expect(s - warned < AutoUpdate.graceWindow, "early: \(s - warned)")
    #expect(!r.audit().contains("grace_over"), "nobody was forced: \(r.audit())")
    #expect(r.audit().contains("grace_quiet"))
    #expect(!r.posts.get().contains(AutoUpdate.noticeLine("1.5.0")), "the grace line was the warning")
    #expect(!FileManager.default.fileExists(atPath: Self.markerPath(r)), "nothing was cut off, so no list")
  }

  /// Only the owner's own hands hold it past the window.
  @Test func theOwnersKeysStillHoldItPastTheWindow() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, "main keys"])
    let u = try Self.ready(r)
    for _ in 0..<20 { Self.step(r, u) }  // 10 minutes
    #expect(r.spawns.get().isEmpty && r.head() == r.a, "typing holds: \(u.status)")
    r.busy.set([Self.alpha])  // the owner stopped typing
    var swapped = false
    for _ in 0..<6 where !swapped {
      Self.step(r, u)
      swapped = !r.spawns.get().isEmpty
    }
    #expect(swapped, "\(u.status)\n\(r.audit())")
  }

  /// Restart now only skips the window.
  @Test func restartNowSkipsTheWindowAndGoesWithBusyThreads() throws {
    let r = try Rig()
    r.busy.set([Self.alpha, Self.beta])
    let u = try Self.ready(r)
    Self.step(r, u)  // the window has begun
    u.updateNow()
    u.queue.sync {}
    var swapped: Double?
    let t0 = r.clock.get()
    for _ in 0..<6 where swapped == nil {
      Self.step(r, u)
      if !r.spawns.get().isEmpty { swapped = r.clock.get() }
    }
    let s = try #require(swapped, "\(u.status)\n\(r.audit())")
    #expect(s - t0 < AutoUpdate.graceWindow, "no window: \(s - t0)")
  }

  /// Unsent text alone is not an agent at work: it keeps its own rule (2 hours, then a saved copy), and the window never starts for it.
  @Test func aDraftAloneDoesNotStartTheWindow() throws {
    let r = try Rig()
    r.busy.set([AutoUpdate.mainDraftReason])
    let u = try Self.ready(r)
    for _ in 0..<20 { Self.step(r, u) }
    #expect(r.spawns.get().isEmpty && !r.posts.get().contains(AutoUpdate.graceLine("1.5.0")))
  }

  /// #1827, Dante's Mac: Main's claude and a thread's agent each keep a long-lived `sh`/git helper of their own, for as long as the session
  /// lasts. The real look (`ProcTable.waitReasons`) names them as background work; that must never hold the update. The table is shaped like
  /// the report: a pane shell, claude under it, and under claude the helper shell.
  static func neverEndingChildren() -> [String] {
    typealias P = BackgroundWork.Proc
    let table: [P] = [
      P(pid: 7000, ppid: 1, name: "zsh", argv: nil), P(pid: 7073, ppid: 7000, name: "claude", argv: nil),
      P(pid: 99970, ppid: 7073, name: "bash", argv: nil), P(pid: 99971, ppid: 99970, name: "git", argv: nil),
      P(pid: 8000, ppid: 1, name: "zsh", argv: nil), P(pid: 8100, ppid: 8000, name: "claude", argv: nil),
      P(pid: 87847, ppid: 8100, name: "bash", argv: nil), P(pid: 87848, ppid: 87847, name: "git", argv: nil),
    ]
    return ProcTable.waitReasons(mainPane: 7000, threadPanes: [8000], table: table).map(\.logToken) + [beta]
  }

  @Test func theLookNamesAnAgentsOwnNeverEndingChildAsBackgroundWork() {
    let why = Self.neverEndingChildren()
    #expect(why.contains { $0.hasPrefix("background work: bash (pid 99970)") } && why.contains { $0.hasPrefix("thread background work: bash (pid 87847)") }, "\(why)")
    #expect(why.allSatisfy { !UpdateWaitReason(logToken: $0).holdsPastGrace }, "none of them is the owner's hands")
  }

  @Test func updateNowInstallsAtOnceWithMainAndAThreadEachOwningANeverEndingChild() throws {
    let r = try Rig()
    r.busy.set(Self.neverEndingChildren())
    let u = try Self.ready(r)
    u.updateNow()
    u.queue.sync {}
    let t0 = r.clock.get()
    var swapped: Double?
    for _ in 0..<6 where swapped == nil {
      Self.step(r, u)
      if !r.spawns.get().isEmpty { swapped = r.clock.get() }
    }
    let s = try #require(swapped, "\(u.status)\n\(r.audit())")
    #expect(s - t0 <= 2 * Self.tick + 1, "at once, not after the window: \(s - t0)")
    if case .waitingForTurn(_, let why, _, _) = u.status { #expect(why.isEmpty) }
  }

  @Test func theAutomaticUpdateInstallsByTheEndOfTheWindowWithThoseChildrenAndNamesThemOnlyInsideIt() throws {
    let r = try Rig()
    r.busy.set(Self.neverEndingChildren())
    let u = try Self.ready(r)
    var swapped: Double?
    var t0: Double?
    var namedAfter = false
    for _ in 0..<30 where swapped == nil {
      Self.step(r, u)
      if t0 == nil, r.posts.get().contains(AutoUpdate.graceLine("1.5.0")) { t0 = r.clock.get() }
      if let t0, r.clock.get() - t0 > AutoUpdate.graceWindow + 2 * Self.tick, case .waitingForTurn(_, let why, _, _) = u.status, !why.isEmpty { namedAfter = true }
      if !r.spawns.get().isEmpty { swapped = r.clock.get() }
    }
    let s = try #require(swapped, "\(u.status)\n\(r.audit())")
    #expect(s - (t0 ?? 0) <= AutoUpdate.graceWindow + 2 * Self.tick + 1, "\(s - (t0 ?? 0))")
    #expect(!namedAfter)
  }

  // MARK: #1871: the kit was already on the release's commit

  /// The new app's health proof as AutoUpdateWiring builds it: the live bridge's status (commit, start time) against the release's commit and
  /// the swap's start, with what the old app wrote into pending.json before the swap.
  static func realProof(_ r: Rig, bridgeCommit: String, startedBefore: Double) -> @Sendable (inout AutoUpdater.Hooks) -> Void {
    let home = r.home
    return { h in
      h.healthyAfterUpdate = { commit, since in
        let now = Date()
        let b = BridgeStatus.decode(
          Data(
            (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(since - startedBefore))","updated_at":"\#(ISOTime.string(now.timeIntervalSince1970 - 2))","bridge_commit":"\#(bridgeCommit)"}"#).utf8))
        let prior = AutoUpdate.priorProof(FileManager.default.contents(atPath: home + "/auto-update/pending.json"), commit: commit)
        return AutoUpdate.healthyAfterUpdate(
          mainRunning: true, bridge: b, now: now, pidAlive: { $0 == 4242 }, commit: commit, since: Date(timeIntervalSince1970: since), bridgeUnderMain: true,
          bridgeWasOnTarget: prior.bridge, helperWasOnTarget: prior.helper)
      }
    }
  }

  /// 0.1.33 to 0.1.34 on .27: the bridge already ran the release's commit, so the update never restarted it, and the gate wanted a start after
  /// the swap: "no report in 300s", rolled back. Now a bridge the old app SAW on the release's commit counts.
  @Test func aKitAlreadyOnTheReleasesCommitUpdatesWithoutRollingBack() throws {
    let r = try Rig()
    r.bridgeCommit.set(String(r.b.prefix(7)))  // the live bridge already runs the release's code
    r.busy.set([Self.alpha])
    let u = try Self.ready(r)
    _ = Self.run(r, u)
    let pending = try JSONDecoder().decode(AutoUpdate.Pending.self, from: Data(contentsOf: URL(fileURLWithPath: r.home + "/auto-update/pending.json")))
    #expect(pending.bridge_on_target == true, "seen before the swap")
    let next = r.runNewApp(healthy: true, hooks: Self.realProof(r, bridgeCommit: String(r.b.prefix(7)), startedBefore: 3600))
    #expect(r.audit().contains("auto_update healthy version=1.5.0"), "\(r.audit())")
    #expect(!r.log().contains("--rollback") && r.head() == r.b)
    next.tick()
    // the rig's checkout has no kit, so the swap's kit step warned (#1893): that is the third line, after the "updated" line
    let posts = r.posts.get()
    #expect(posts.count == 3, "\(posts)")
    #expect(posts[1].hasPrefix("Talos updated to 1.5.0"), "\(posts)")
    #expect(posts[2].hasPrefix("Updated to 1.5.0, but your agent's tools could not be updated"), "\(posts)")
  }

  /// It cannot pass falsely: a bridge on the release's commit by the time of the check, but NOT when the old app looked (it ran older code and
  /// started before the swap), is still a bridge that was not restarted onto it.
  @Test func aBridgeThatWasOnOlderCodeAndNeverRestartedStillRollsBack() throws {
    let r = try Rig()
    r.bridgeCommit.set(String(r.a.prefix(7)))  // old code at the time of the swap
    r.busy.set([Self.alpha])
    let u = try Self.ready(r)
    _ = Self.run(r, u)
    _ = r.runNewApp(healthy: true, hooks: Self.realProof(r, bridgeCommit: String(r.b.prefix(7)), startedBefore: 3600))
    #expect(!r.audit().contains("auto_update healthy"), "\(r.audit())")
  }

  @Test func aRecordForAnotherReleaseOrWithoutTheFlagsProvesNothing() {
    func rec(_ commit: String, bridge: Bool?) -> Data {
      let p = AutoUpdate.Pending(version: "1.5.0", old_version: "1.4.0", checkout: "/home/alex/talos", old_ref: "main", old_head: "a", helper_pid: 1, started_at: "2026-12-16T00:00:00Z")
      var q = p
      q.commit = commit
      q.bridge_on_target = bridge
      return try! JSONEncoder().encode(q)
    }
    let target = "0123456789abcdef0123456789abcdef01234567"
    #expect(AutoUpdate.priorProof(rec(target, bridge: true), commit: target).bridge)
    #expect(!AutoUpdate.priorProof(rec(target, bridge: nil), commit: target).bridge, "an older record")
    #expect(!AutoUpdate.priorProof(rec("fedcba9876543210fedcba9876543210fedcba98", bridge: true), commit: target).bridge, "another release")
    #expect(!AutoUpdate.priorProof(nil, commit: target).bridge && !AutoUpdate.priorProof(Data("x".utf8), commit: target).helper)
  }

  /// The SDK: the helper on the release's commit is not restarted either; its own record (pid and commit) is the proof, and SDK Main's child must
  /// have started under that helper.
  @Test func theSdkHelperAlreadyOnTheReleaseCountsOnlyWithItsOwnRecordAndAMainChildStartedUnderIt() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let commit = "0123456789abcdef0123456789abcdef01234567", swap = now.addingTimeInterval(-120), old = now.addingTimeInterval(-9000)
    let b = BridgeStatus.decode(
      Data(
        (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(old.timeIntervalSince1970))","updated_at":"\#(ISOTime.string(now.timeIntervalSince1970 - 3))","bridge_commit":"0123456"}"#).utf8))
    func ok(helper: Date?, main: Date?, helperOn: Bool) -> Bool {
      AutoUpdate.healthyAfterUpdate(
        mainRunning: false, bridge: b, now: now, pidAlive: { $0 == 4242 }, commit: commit, since: swap, bridgeUnderMain: false,
        sdk: AutoUpdate.SdkProof(mainUp: true, helperStart: helper, mainStart: main), bridgeWasOnTarget: true, helperWasOnTarget: helperOn)
    }
    let helperStart = now.addingTimeInterval(-8000)
    #expect(ok(helper: helperStart, main: helperStart.addingTimeInterval(5), helperOn: true))
    #expect(!ok(helper: helperStart, main: helperStart.addingTimeInterval(5), helperOn: false), "the helper was not seen on the release")
    #expect(!ok(helper: helperStart, main: helperStart.addingTimeInterval(-5), helperOn: true), "Main's child older than its helper")
    #expect(!ok(helper: helperStart, main: nil, helperOn: true))
  }

  // MARK: #1827, Dante's CLI Main: the new app after a swap that left the old Main pane and the helper running

  /// The sequence on a Mac with Main in a tmux pane: the old version's Main is alive (old bridge on old code), the helper is stale, a thread is busy.
  /// The swap runs; the new app finds its pending update and, in its own ticks, restarts Main onto the release and the helper onto the release,
  /// and writes the health file only once the bridge is the new one. Fake Main/helper, the real health proof and the real pending record.
  @Test func theNewAppRestartsAnOldMainAndAStaleHelperAndReportsHealthWithinTheBudget() throws {
    let r = try Rig()
    r.bridgeCommit.set(String(r.a.prefix(7)))
    r.busy.set([Self.alpha])
    let u = try Self.ready(r)
    _ = Self.run(r, u)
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
    #expect(r.audit().contains("auto_update healthy version=1.5.0"), "\(r.audit())")
    #expect(events.get().first == "main:" + String(r.b.prefix(7)), "Main first: \(events.get())")
    #expect(events.get().contains("helper:" + String(r.b.prefix(7))), "the helper is restarted onto the release: \(events.get())")
    #expect(Date().timeIntervalSince(t0) < 120, "well inside the swap's 300 s wait")
    #expect(!r.log().contains("--rollback") && r.head() == r.b)
  }
}
