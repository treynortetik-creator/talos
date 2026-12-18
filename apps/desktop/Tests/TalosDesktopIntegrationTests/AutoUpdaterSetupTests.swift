import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #1872: a Mac whose setup never finished (Main has never come up) could never update: every gate asked for a healthy Main. The three gates
/// before the swap skip the Main questions there, the pending record says so, and the new app proves itself by being up on the version.
@Suite("Update: a Mac whose setup never finished can update", .serialized)
struct AutoUpdaterSetupTests {
  typealias Rig = AutoUpdaterTests.Rig

  static func marker(_ r: Rig) -> String { r.home + "/auto-update/setup-finished.json" }

  static func pending(_ r: Rig) throws -> AutoUpdate.Pending {
    try JSONDecoder().decode(AutoUpdate.Pending.self, from: Data(contentsOf: URL(fileURLWithPath: r.home + "/auto-update/pending.json")))
  }

  /// The old app (setup unfinished, Main down) swaps; the Main questions are never asked.
  static func unfinishedSwap(
    _ r: Rig, asked: AutoUpdaterTests.Box<Int> = .init(0), more: (@Sendable (inout AutoUpdater.Hooks) -> Void)? = nil,
    healthWait: Double? = nil
  ) throws -> AutoUpdater {
    try r.publish()
    r.setupDone.set(false)
    let u = r.updater(realSwap: true, options: { if let healthWait { $0.healthWait = healthWait } }, hooks: { h in
      h.healthy = { [asked] in asked.edit { $0 += 1 }; return false }
      h.sdkMainUp = { [asked] in asked.edit { $0 += 1 }; return false }
      h.mainCanRestart = { [asked] in asked.edit { $0 += 1 }; return false }
      more?(&h)
    })
    r.driveToSwap(u)
    return u
  }

  // MARK: the three gates

  @Test func theFinalAndPrepareGatesSkipMainWhenSetupNeverFinishedAndTheRecordSaysSo() throws {
    let r = try Rig()
    let asked = AutoUpdaterTests.Box(0)
    _ = try Self.unfinishedSwap(r, asked: asked)
    #expect(r.spawns.get().count == 1, "it swapped with Main down: \(r.audit())")
    #expect(asked.get() == 0, "no Main question was asked")
    #expect(try Self.pending(r).setup_unfinished == true)
    #expect(!FileManager.default.fileExists(atPath: Self.marker(r)), "setup has not finished, so nothing is recorded")
  }

  @Test func aFinishedSetupWithMainDownIsStillPostponedAndWritesNoFlag() throws {
    let r = try Rig()
    try r.publish()
    r.healthyNow.set(false)
    let u = r.updater(realSwap: true)
    r.driveToSwap(u)
    #expect(r.spawns.get().isEmpty)
    #expect(r.audit().contains("postponed retry_s=1800 version=1.5.0 why=this app is not healthy itself"), "\(r.audit())")
    #expect(FileManager.default.fileExists(atPath: Self.marker(r)), "setup was finished, and that is now on record")
  }

  @Test func theOtherGatesStayForAnUnfinishedSetup() throws {
    let r = try Rig()
    try r.publish()
    r.setupDone.set(false)
    r.healthyNow.set(false)
    r.busy.set(["main: busy"])
    let u = r.updater(realSwap: true)
    r.driveToSwap(u, max: 4)  // inside the grace window
    #expect(r.spawns.get().isEmpty && !r.log().contains("pnpm"), "a busy Main still holds it")
    r.busy.set([])
    r.driveToSwap(u)
    #expect(r.spawns.get().count == 1)
  }

  @Test func theGraceGateSkipsMainToo() throws {
    let r = try Rig()
    r.busy.set([GraceUpdateTests.alpha, GraceUpdateTests.beta])
    r.setupDone.set(false)
    r.healthyNow.set(false)
    r.mainCanRestart.set(false)
    let u = try GraceUpdateTests.ready(r)
    for _ in 0..<(2 * 3600 / 30) where r.spawns.get().isEmpty { GraceUpdateTests.step(r, u) }
    #expect(r.posts.get().contains(AutoUpdate.graceLine("1.5.0")), "\(r.posts.get())")
    #expect(!r.posts.get().contains(AutoUpdate.gateLine("1.5.0", notHealthy: true)) && r.spawns.get().count == 1, "\(r.audit())")
  }

  @Test func theCatchUpGateSkipsMainForAnUnfinishedSetup() throws {
    let r = try Rig()
    r.restartAnswer.set(.notNeeded)  // no Main runs
    let u = AutoUpdaterCatchupTests.launch(r, commit: r.b, proves: false, hooks: { $0.healthy = { false }; $0.setupDone = { false } })
    AutoUpdaterCatchupTests.drive(r, u, max: 40)  // past the 600 s proof time: a run that waited on Main would have rolled back
    #expect(r.head() == r.b, "the checkout caught up with Main down")
    #expect(r.audit().contains("auto_update catchup_done") && !r.audit().contains("rollback"), "\(r.audit())")
    let s = try Rig()  // a finished setup keeps today's gate
    AutoUpdaterCatchupTests.drive(s, AutoUpdaterCatchupTests.launch(s, commit: s.b, hooks: { $0.healthy = { false } }))
    AutoUpdaterCatchupTests.nothingHappened(s, head: s.a)
  }

  // MARK: the marker

  @Test func theMarkerIsWrittenOnTheFirstDoneAndKeepsTheGatesAfterwards() throws {
    let r = try Rig()
    try r.publish()
    r.setupDone.set(false)
    let u = r.updater(realSwap: true)
    u.tick()
    #expect(!FileManager.default.fileExists(atPath: Self.marker(r)))
    r.setupDone.set(true)
    u.tick()
    #expect(FileManager.default.fileExists(atPath: Self.marker(r)))
    // Claude signs out later: it is not a Mac whose setup never finished
    r.setupDone.set(false)
    r.healthyNow.set(false)
    r.driveToSwap(u, max: 10)
    #expect(r.spawns.get().isEmpty && r.audit().contains("why=this app is not healthy itself"), "\(r.audit())")
  }

  // MARK: after the swap

  @Test func theNewAppWithNoMainIsHealthyOnceItIsUpOnTheVersion() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r)
    let next = r.runNewApp(healthy: false, hooks: { $0.setupDone = { false } })
    #expect(r.audit().contains("auto_update healthy version=1.5.0"), "\(r.audit())")
    #expect(r.head() == r.b && !r.log().contains("--rollback"))
    #expect(r.healthAsked.get().isEmpty, "no Main proof is waited for")
    #expect(Set(r.mainRestarts.get()) == [r.b], "a running bridge is still restarted onto the release (a no-op when none runs): \(r.mainRestarts.get())")
    next.tick()
    #expect(r.posts.get().contains(AutoUpdate.updatedLine("1.5.0")), "\(r.posts.get())")
  }

  @Test func aNewAppThatNeverComesUpIsRolledBackAsToday() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r)
    _ = waitUntil(timeout: 30, poll: 0.2) { !r.swapRunning }  // nobody reports: the swap gives up and goes back
    #expect(!r.audit().contains("auto_update healthy"))
    #expect(r.log().contains("--rollback") && r.head() == r.a)
  }

  @Test func ifMainIsUpTheNormalProofApplies() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r)
    _ = r.runNewApp(healthy: false, hooks: { $0.mainIsUp = { true } })
    #expect(!r.audit().contains("auto_update healthy") && r.log().contains("--rollback") && r.head() == r.a, "the proof failed")
    #expect(!r.healthAsked.get().isEmpty, "it asked the normal proof")
    let s = try Rig()
    _ = try Self.unfinishedSwap(s)
    _ = s.runNewApp(healthy: true, hooks: { $0.mainIsUp = { true } })
    #expect(s.audit().contains("auto_update healthy version=1.5.0") && s.head() == s.b)
  }

  @Test func aRecordWithoutTheFlagIsProvedAsToday() throws {
    let r = try Rig()
    try r.publish()
    let u = r.updater(realSwap: true)
    r.driveToSwap(u)
    #expect(try Self.pending(r).setup_unfinished == nil)
    _ = r.runNewApp(healthy: false, hooks: { $0.setupDone = { false } })  // this app's own state does not matter: the record decides
    #expect(!r.audit().contains("auto_update healthy") && r.log().contains("--rollback"))
  }

  // MARK: a Mac never set up at all: no timer, one look at launch

  /// The new app on 1.5.0 that never ticks (its timer is off with no desktop.json), after an old app swapped; `flag` is the record's flag.
  static func newAppNeverTicking(_ r: Rig, flagged: Bool, version: String = "1.5.0", lookEvery: Double = 0.2) throws -> AutoUpdater {
    try r.publish()
    r.setupDone.set(false)
    let old = r.updater(realSwap: true, options: { $0.healthWait = 15 }, hooks: { h in
      h.mainIsUp = { !flagged }  // up at the old app's gates: the record carries no flag
      h.healthy = { true }
    })
    r.driveToSwap(old)
    // the swap clears an old health file, then installs: the new app starts after that, as the real one does
    #expect(waitUntil(timeout: 20, poll: 0.1) { r.log().contains("--no-relay-wait") }, "the swap installed: \(r.log())")
    return r.updater(version: version, healthy: false, realSwap: true, options: { $0.launchLookEvery = lookEvery }, hooks: { $0.setupDone = { false } })
  }

  static func pendingGone(_ r: Rig) -> Bool { !FileManager.default.fileExists(atPath: r.home + "/auto-update/pending.json") }

  @Test func aNeverStartedNewAppReportsHealthAtLaunchWhenSetupWasUnfinished() throws {
    let r = try Rig()
    let app = try Self.newAppNeverTicking(r, flagged: true)
    defer { app.stop() }  // a re-look must not outlive the rig (its env is unowned)
    #expect(try Self.pending(r).setup_unfinished == true)
    app.launchLook()
    #expect(waitUntil(timeout: 20, poll: 0.1) { r.audit().contains("auto_update healthy version=1.5.0") }, "\(r.audit())")
    #expect(FileManager.default.fileExists(atPath: r.home + "/auto-update/healthy-1.5.0.json"))
    _ = waitUntil(timeout: 30, poll: 0.2) { !r.swapRunning }
    #expect(r.head() == r.b && !r.log().contains("--rollback"), "the update stayed: \(r.head()) \(r.b) \(r.log()) \(r.audit())")
  }

  /// R1-1: the swap helper is still alive at launch (it polls for the health file), so the first look only says "restarting". With no tick on
  /// this Mac, the launch look looks again until the swap has ended: then the line is posted and the records go.
  @Test func theLaunchLookLooksAgainUntilTheSwapHasEndedAndSettlesTheUpdate() throws {
    let r = try Rig()
    let app = try Self.newAppNeverTicking(r, flagged: true)
    defer { app.stop() }
    app.launchLook()  // no tick is ever called on app
    #expect(waitUntil(timeout: 40, poll: 0.1) { app.status == .done(version: "1.5.0") }, "\(app.status) \(r.audit())")
    #expect(waitUntil(timeout: 10, poll: 0.1) { Self.pendingGone(r) }, "the pending record went: \(r.audit())")
    #expect(r.audit().contains("auto_update updated from=1.4.0 version=1.5.0"), "\(r.audit())")
    #expect(r.posts.get().contains { $0.contains("1.5.0") }, "the updated line was posted: \(r.posts.get())")
  }

  /// Setup finishing in the same run starts the timer: the launch look's re-looks stop, so the timer's own looks are the only ones.
  @Test func startingTheTimerEndsTheLaunchLooksReLooks() throws {
    let r = try Rig()
    let app = try Self.newAppNeverTicking(r, flagged: false, lookEvery: 0.1)  // unflagged: no proof, so the re-looks keep going
    app.launchLook()
    app.queue.sync {}
    #expect(app.launchLookTimer != nil)
    app.start()
    app.queue.sync {}
    #expect(app.launchLookTimer == nil)
    app.stop()
    _ = waitUntil(timeout: 30, poll: 0.2) { !r.swapRunning }
  }

  @Test func aNeverStartedNewAppWithAnUnflaggedRecordWaitsForMainsProof() throws {
    let r = try Rig()
    let app = try Self.newAppNeverTicking(r, flagged: false)
    defer { app.stop() }  // unflagged: the re-looks run until the cap, past this test
    #expect(try Self.pending(r).setup_unfinished == nil)
    app.launchLook()
    app.queue.sync {}  // the look has run
    #expect(!r.audit().contains("auto_update healthy"), "\(r.audit())")
    #expect(!FileManager.default.fileExists(atPath: r.home + "/auto-update/healthy-1.5.0.json"))
    _ = waitUntil(timeout: 30, poll: 0.2) { !r.swapRunning }
  }

  /// The updater's records as bytes (nil: no such file), to show a look changed nothing.
  static func files(_ r: Rig) -> [String?] {
    ["pending.json", "result.json", "healthy-1.5.0.json", "healthy-1.6.0.json"].map {
      FileManager.default.contents(atPath: r.home + "/auto-update/" + $0).map { String(decoding: $0, as: UTF8.self) }
    }
  }

  /// R1-4: no record, or another version's record: no status change, no audit line, no settle, no file touched.
  @Test func theLaunchLookChangesNothingWithoutARecordForThisVersion() throws {
    let r = try Rig()
    r.setupDone.set(false)
    let none = r.updater(version: "1.5.0", healthy: false, realSwap: true, hooks: { $0.setupDone = { false } })
    defer { none.stop() }
    let status0 = none.status, files0 = Self.files(r)
    none.launchLook()
    none.queue.sync {}
    #expect(r.audit().isEmpty && Self.files(r) == files0 && none.status == status0 && none.launchLookTimer == nil, "no record: \(r.audit())")
    let r2 = try Rig()  // a record for 1.5.0, an app on 1.6.0
    let other = try Self.newAppNeverTicking(r2, flagged: true, version: "1.6.0")
    defer { other.stop() }
    let status1 = other.status, files1 = Self.files(r2), audit1 = r2.audit()
    other.launchLook()
    other.queue.sync {}
    #expect(other.status == status1, "status stayed \(status1), is \(other.status)")
    #expect(Self.files(r2) == files1 && r2.audit() == audit1 && other.launchLookTimer == nil, "\(r2.audit())")
    #expect(!FileManager.default.fileExists(atPath: r2.home + "/auto-update/healthy-1.6.0.json"))
    #expect(!FileManager.default.fileExists(atPath: r2.home + "/auto-update/healthy-1.5.0.json"))
    _ = waitUntil(timeout: 30, poll: 0.2) { !r2.swapRunning }
  }

  // MARK: review round 1 (R1-1 ... R1-8)

  /// R1-1: setup finished between the prepare and the swap: the record still says unfinished, but this app knows better.
  @Test func aSetupThatFinishedBeforeTheSwapGetsTheNormalProofOnTheNewApp() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r)
    #expect(try Self.pending(r).setup_unfinished == true)
    r.setupDone.set(true)  // the owner finished setup while the swap ran: the new app sees the marker come
    _ = r.runNewApp(healthy: false)
    #expect(!r.healthAsked.get().isEmpty, "the normal proof was asked")
    #expect(!r.audit().contains("auto_update healthy") && r.log().contains("--rollback") && r.head() == r.a, "\(r.audit())")
  }

  /// R1-1: Main came up after the prepare: the last look before the swap takes the normal path and the record no longer says unfinished.
  @Test func theFinalGateRewritesTheFlagWhenMainIsUpByThen() throws {
    let r = try Rig()
    try r.publish()
    r.setupDone.set(false)
    let pendingFile = r.home + "/auto-update/pending.json"
    let u = r.updater(realSwap: true, hooks: { h in
      h.mainIsUp = { FileManager.default.fileExists(atPath: pendingFile) }  // down for the first gate, up once the prepare has written its record
    })
    r.driveToSwap(u)
    #expect(r.spawns.get().count == 1, "it swapped: \(r.audit())")
    #expect(try Self.pending(r).setup_unfinished == nil, "the flag was cleared before the swap")
  }

  /// R1-1, the other way: Main was up for the prepare and is gone by the last look: the record says unfinished then.
  @Test func theFinalGateSetsTheFlagWhenMainWentAwayAfterThePrepare() throws {
    let r = try Rig()
    try r.publish()
    r.setupDone.set(false)
    let pendingFile = r.home + "/auto-update/pending.json"
    let u = r.updater(realSwap: true, hooks: { h in
      h.healthy = { true }
      h.mainIsUp = { !FileManager.default.fileExists(atPath: pendingFile) ? true : false }
    })
    // Main is up for the first gate (the normal questions pass), gone at the last look (no questions): swaps, flagged
    r.driveToSwap(u)
    #expect(r.spawns.get().count == 1, "\(r.audit())")
    #expect(try Self.pending(r).setup_unfinished == true)
  }

  /// R1-3: the same rule on both sides. Setup unfinished but Main up: the three gates ask their questions, as the new app will.
  @Test func anUnfinishedSetupWithMainUpIsHeldToTheNormalGates() throws {
    let r = try Rig()
    try r.publish()
    r.setupDone.set(false)
    r.mainUp.set(true)
    r.healthyNow.set(false)
    let u = r.updater(realSwap: true)
    r.driveToSwap(u)
    #expect(r.spawns.get().isEmpty && r.audit().contains("why=this app is not healthy itself"), "\(r.audit())")
  }

  @Test func theFinalGateAsksItsQuestionsWhenMainIsUpByThen() throws {
    let r = try Rig()
    try r.publish()
    r.setupDone.set(false)
    r.healthyNow.set(false)
    let pendingFile = r.home + "/auto-update/pending.json"
    let u = r.updater(realSwap: true, hooks: { h in h.mainIsUp = { FileManager.default.fileExists(atPath: pendingFile) } })
    r.driveToSwap(u, max: 12)
    #expect(r.spawns.get().isEmpty, "Main came up during the prepare: the final gate asks for a healthy Main")
    #expect(r.audit().contains("why=this app is not healthy itself"), "\(r.audit())")
  }

  @Test func theGraceGateAsksItsQuestionsWhenMainIsUp() throws {
    let r = try Rig()
    r.busy.set([GraceUpdateTests.alpha, GraceUpdateTests.beta])
    r.setupDone.set(false)
    r.mainUp.set(true)
    r.healthyNow.set(false)
    let u = try GraceUpdateTests.ready(r)
    for _ in 0..<(2 * 3600 / 30) where r.spawns.get().isEmpty { GraceUpdateTests.step(r, u) }
    #expect(r.posts.get().contains(AutoUpdate.gateLine("1.5.0", notHealthy: true)) && r.spawns.get().isEmpty, "\(r.audit())")
  }

  @Test func theCatchUpGateAsksItsQuestionsWhenMainIsUp() throws {
    let r = try Rig()
    let u = AutoUpdaterCatchupTests.launch(r, commit: r.b, hooks: { $0.healthy = { false }; $0.setupDone = { false }; $0.mainIsUp = { true } })
    AutoUpdaterCatchupTests.drive(r, u)
    AutoUpdaterCatchupTests.nothingHappened(r, head: r.a)
  }

  /// R1-4: Main sits at sign-in (starting, never up): the proving step does not wait on it, so the run ends before its deadline.
  @Test func theCatchUpProofDoesNotWaitOnAMainThatNeverComesUpOnAnUnfinishedSetup() throws {
    let r = try Rig()
    r.restartAnswer.set(.notYet)
    let u = AutoUpdaterCatchupTests.launch(r, commit: r.b, proves: false, hooks: { $0.healthy = { false }; $0.setupDone = { false } })
    AutoUpdaterCatchupTests.drive(r, u, max: 40)  // 40 x 30 s: well past the 600 s proof time
    #expect(r.head() == r.b, "\(r.audit())")
    #expect(r.audit().contains("auto_update catchup_done"), "\(r.audit())")
    #expect(!r.audit().contains("rollback") && r.healthAsked.get().isEmpty, "\(r.audit())")
  }

  /// R1-2 / R1-7: the record of an SDK Main on a Mac whose setup never finished. The helper's kickstart is Main's restart on the SDK: it is
  /// still asked for, without waiting for its proof, and the update is kept.
  @Test func anSdkRecordOfAnUnfinishedSetupStillRestartsTheHelperAndKeepsTheUpdate() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r, more: { $0.mainOnSdk = { true } })
    let p = try Self.pending(r)
    #expect(p.main_runtime == "sdk" && p.setup_unfinished == true)
    let helper = AutoUpdaterTests.Box<[String]>([])
    let next = r.runNewApp(
      healthy: false,
      hooks: { h in
        h.setupDone = { false }
        h.mainOnSdk = { true }
        h.restartHelperOnto = { [helper] head in helper.edit { $0.append(head) }; return .notNeeded }
      })
    #expect(Set(r.mainRestarts.get()) == [r.b], "the SDK helper kickstart (restartMainForUpdate) was asked for: \(r.mainRestarts.get())")
    #expect(Set(helper.get()) == [r.b], "and the helper restart")
    #expect(r.healthAsked.get().isEmpty && r.audit().contains("auto_update healthy version=1.5.0"), "\(r.audit())")
    #expect(r.head() == r.b && !r.log().contains("--rollback"))
    next.tick()
    #expect(r.posts.get().contains(AutoUpdate.updatedLine("1.5.0")))
  }

  /// R1-8: the updater as the app starts it (`start()`: its own timer ticks, nobody calls tick()) writes the health file for a flagged update.
  @Test func aFlaggedUpdateWritesItsHealthFileFromTheUpdatersOwnTimer() throws {
    let r = try Rig()
    _ = try Self.unfinishedSwap(r, healthWait: 40)  // the swap waits long enough for the timer's first tick (5 s)
    let app = r.updater(
      version: "1.5.0", healthy: false, realSwap: true, quietPoll: 0.2, hooks: { $0.setupDone = { false } })
    app.start()  // what the app's startAutoUpdater does: the first tick is 5 s after
    defer { app.stop() }
    let health = r.home + "/auto-update/healthy-1.5.0.json"
    #expect(waitUntil(timeout: 30, poll: 0.2) { FileManager.default.fileExists(atPath: health) || !r.swapRunning }, "the swap ended")
    #expect(r.audit().contains("auto_update healthy version=1.5.0"), "\(r.audit())")
    #expect(r.head() == r.b && !r.log().contains("--rollback"), "kept: \(r.log())")
  }

  // MARK: the record

  @Test func theRecordRoundTripsAndOlderOnesDecode() throws {
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: "/Users/alex/talos", old_ref: "main", old_head: "abc", helper_pid: 7, started_at: "2026-12-18T10:00:00Z")
    #expect(!String(decoding: try JSONEncoder().encode(p), as: UTF8.self).contains("setup_unfinished"), "absent unless set")
    p.setup_unfinished = true
    let back = try JSONDecoder().decode(AutoUpdate.Pending.self, from: JSONEncoder().encode(p))
    #expect(back == p && back.setup_unfinished == true)
    let old = Data(
      #"{"v":1,"version":"1.5.0","old_version":"1.4.0","checkout":"/Users/alex/talos","old_ref":"main","old_head":"abc","helper_pid":7,"started_at":"2026-12-18T10:00:00Z"}"#
        .utf8)
    #expect(try JSONDecoder().decode(AutoUpdate.Pending.self, from: old).setup_unfinished == nil)
  }

  // MARK: what the owner sees

  @Test func aPostponementStaysOnTheWindowAfterACheckInsteadOfSayingReady() throws {
    let r = try Rig()
    try r.publish()
    r.healthyNow.set(false)
    let u = r.updater()
    for _ in 0..<12 { u.tick(); r.clock.edit { $0 += 30 } }
    guard case .postponed = u.status else { Issue.record("status was \(u.status)"); return }
    u.checkNow()  // the window opening asks for a look
    u.queue.sync {}
    guard case .postponed(_, let why) = u.status else { Issue.record("a check turned it into \(u.status)"); return }
    #expect(why == AutoUpdate.postponedWhy(notHealthy: true))
  }

  @Test func theWindowMenuAndBannerSayWaitingWithTheReasonNeverReady() {
    let s = UpdateStatus.postponed(version: "0.1.37", why: AutoUpdate.postponedWhy(notHealthy: true))
    #expect(s.words.headline == "Update to Talos 0.1.37 is waiting")
    #expect(s.words.detail.contains("Your agent isn\u{2019}t running normally."))
    let menu = UpdateMenu.title(s)
    #expect(menu.contains("waiting") && menu.contains("your agent isn\u{2019}t running normally") && !menu.contains("ready"), "\(menu)")
    let banner = UpdateBanner.announce(s, announced: []) ?? ""
    #expect(banner.contains("waiting") && banner.contains("Your agent isn\u{2019}t running normally.") && !banner.contains("ready"), "\(banner)")
    for text in [s.words.headline, s.words.detail, menu, banner] { #expect(MacWords.forbiddenWords(in: text).isEmpty) }
  }

  /// R1-6: only a reason that starts with a name keeps its capital inside the sentence.
  @Test func theMenuKeepsTheCapitalOfAReasonThatStartsWithTalos() {
    let own = UpdateMenu.title(.postponed(version: "0.1.37", why: "Talos stopped because you started typing."))
    #expect(own == "Update to 0.1.37 is waiting: Talos stopped because you started typing\u{2026}", "\(own)")
    let plain = UpdateMenu.title(.postponed(version: "0.1.37", why: AutoUpdate.postponedWhy(notHealthy: false)))
    #expect(plain == "Update to 0.1.37 is waiting: your main agent might not come back after a restart\u{2026}", "\(plain)")
  }
}
