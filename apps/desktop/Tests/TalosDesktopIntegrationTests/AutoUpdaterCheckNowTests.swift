import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// "Check for Updates", "Update now", the check-now.json request and what the update window is told, on the same real rig as
/// AutoUpdaterTests (a signed file feed, a real git clone, the real apply script).
@Suite("Check for updates: the updater")
struct AutoUpdaterCheckNowTests {
  typealias Rig = AutoUpdaterTests.Rig
  typealias Box = AutoUpdaterTests.Box

  /// Each status the updater published, in order.
  static func recorder() -> (Box<[UpdateStatus]>, @Sendable (inout AutoUpdater.Hooks) -> Void) {
    let seen = Box<[UpdateStatus]>([])
    return (seen, { h in h.onStatus = { s in seen.edit { $0.append(s) } } })
  }

  static func requestPath(_ r: Rig) -> String { r.home + "/auto-update/" + CheckNowRequest.fileName }

  static func writeRequest(_ r: Rig, _ json: String) throws {
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    try Data(json.utf8).write(to: URL(fileURLWithPath: requestPath(r)))
  }

  static func fresh(_ r: Rig, ageSeconds: Double = 2) -> String {
    #"{"v":1,"action":"check","ts":"\#(ISOTime.string(Date().timeIntervalSince1970 - ageSeconds))"}"#
  }

  // MARK: check-now.json

  @Test func aFreshRequestFileRunsExactlyOneCheckAndIsRemoved() throws {
    let r = try Rig()
    try r.publish(version: "1.4.0")  // the same as the running one: a check ends "up to date"
    let (seen, tweak) = Self.recorder()
    let u = r.updater(hooks: tweak)
    u.tick()  // the launch check
    #expect(r.fetches.get() == 2)
    try Self.writeRequest(r, Self.fresh(r))
    u.tick()
    #expect(r.fetches.get() == 4, "one more look at the feed (manifest and signature)")
    #expect(!FileManager.default.fileExists(atPath: Self.requestPath(r)), "the request is consumed")
    u.tick()
    u.tick()
    #expect(r.fetches.get() == 4, "a request is answered once")
    #expect(r.audit().contains("auto_update check_now"))
    #expect(seen.get().last == .upToDate(version: "1.4.0"))
  }

  @Test func aStaleFutureOrMalformedRequestIsIgnoredAndRemoved() throws {
    let r = try Rig()
    try r.publish(version: "1.4.0")
    let u = r.updater()
    u.tick()
    let now = Date().timeIntervalSince1970
    let bad = [
      #"{"v":1,"action":"check","ts":"\#(ISOTime.string(now - 3600))"}"#,  // left behind an hour ago
      #"{"v":1,"action":"check","ts":"\#(ISOTime.string(now + 3600))"}"#,  // from the future
      #"{"v":1,"action":"install","ts":"\#(ISOTime.string(now))"}"#, #"{"v":9,"action":"check","ts":"\#(ISOTime.string(now))"}"#,
      "garbage", #"["check"]"#, String(repeating: "a", count: 5000),
    ]
    for json in bad {
      try Self.writeRequest(r, json)
      u.tick()
      #expect(r.fetches.get() == 2, "no check for \(json.prefix(50))")
      #expect(!FileManager.default.fileExists(atPath: Self.requestPath(r)), "removed: \(json.prefix(50))")
    }
    #expect(r.audit().contains("check_now_ignored why=stale") && r.audit().contains("why=ahead") && r.audit().contains("why=wrongAction"))
  }

  /// A link in the folder, or a directory, is never read as the request (it could point at any file of the owner's).
  @Test func aRequestThatIsALinkIsNeverFollowed() throws {
    let r = try Rig()
    try r.publish(version: "1.4.0")
    let u = r.updater()
    u.tick()
    let target = r.root + "/elsewhere.json"
    try Data(Self.fresh(r).utf8).write(to: URL(fileURLWithPath: target))
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: Self.requestPath(r), withDestinationPath: target)
    u.tick()
    #expect(r.fetches.get() == 2, "a link is not a request")
    #expect(FileManager.default.fileExists(atPath: target), "what it pointed at is untouched")
    #expect(r.audit().contains("check_now_ignored"))
  }

  @Test func switchedOffARequestChecksNothingAndTheWindowSaysWhy() throws {
    let r = try Rig()
    try r.publish()
    r.on.set(false)
    let (seen, tweak) = Self.recorder()
    let u = r.updater(hooks: tweak)
    try Self.writeRequest(r, Self.fresh(r))
    u.tick()
    #expect(r.fetches.get() == 0 && r.downloads.get() == 0)
    #expect(!FileManager.default.fileExists(atPath: Self.requestPath(r)))
    u.checkNow()
    u.queue.sync {}
    #expect(seen.get().last == .off, "the menu's own check says why nothing happened")
  }

  /// #1323: Install this update with the setting off fetches and readies this one release; the timer's next look keeps it (it is not
  /// dropped as "switched off"), and the setting itself stays off.
  @Test func switchedOffInstallThisUpdateReadiesThisOneAndTheSettingStaysOff() throws {
    let r = try Rig()
    try r.publish()
    r.on.set(false)
    let (seen, tweak) = Self.recorder()
    let u = r.updater(hooks: tweak)
    u.installOnce()
    u.queue.sync {}
    #expect(seen.get().last == .ready(version: "1.5.0"), "\(seen.get())")
    #expect(r.downloads.get() == 1)
    u.tick()
    #expect(u.status == .ready(version: "1.5.0"), "a look while off keeps the update the owner asked for")
    #expect(!r.on.get())
  }

  // MARK: the window's live state

  @Test func theWindowSeesCheckingDownloadingVerifyingThenReady() throws {
    let r = try Rig()
    try r.publish()
    let (seen, tweak) = Self.recorder()
    let u = r.updater(hooks: tweak)
    u.tick()
    // the zip is 3 bytes: nothing has arrived, then all of it
    #expect(
      seen.get() == [
        .checking, .downloading(version: "1.5.0", progress: DownloadProgress(received: 0, total: 3)),
        .downloading(version: "1.5.0", progress: DownloadProgress(received: 3, total: 3)), .verifying(version: "1.5.0"),
        .ready(version: "1.5.0"),
      ], "\(seen.get())")
    #expect(UpdateMenu.title(u.status) == "Update to 1.5.0\u{2026}" && UpdateMenu.showsDot(u.status))
  }

  @Test func aDownloadThatBreaksOffSaysSoAndTheRetryCountsFromZero() throws {
    let r = try Rig()
    try r.publish()
    let (seen, tweak) = Self.recorder()
    let late = Box<(@Sendable (Int) -> Void)?>(nil)
    let u = r.updater(hooks: { h in
      tweak(&h)
      let real = h.download
      h.download = { url, path, max, t, progress in
        if late.get() != nil { return real(url, path, max, t, progress) }
        late.set(progress)
        progress(2)
        return false
      }
    })
    u.checkNow()  // the owner's own check: the timer's first failure is kept quiet (AutoUpdaterRetry.swift)
    u.queue.sync {}
    guard case .failed = u.status else { Issue.record("\(u.status)"); return }
    late.get()?(3)
    guard case .failed = u.status else { Issue.record("a late report replaced the failure: \(u.status)"); return }
    seen.set([])
    u.checkNow()
    u.queue.sync {}
    let zero = UpdateStatus.downloading(version: "1.5.0", progress: DownloadProgress(received: 0, total: 3))
    #expect(seen.get().first { $0.downloadFraction != nil } == zero, "\(seen.get())")
    #expect(u.status == .ready(version: "1.5.0"))
  }

  @Test func aFailureIsOneLineAndTheLogPath() throws {
    let r = try Rig()
    try r.publish(sha: String(repeating: "0", count: 64))  // the zip is not the file the release names
    let (seen, tweak) = Self.recorder()
    let u = r.updater(hooks: tweak)
    u.tick()
    guard case .failed(let line, let log, let cause) = u.status else { Issue.record("not failed: \(u.status) \(seen.get())"); return }
    #expect(!line.contains("\n") && line.contains("1.5.0") && line.contains("1.4.0"), "one line naming both versions: \(line)")
    #expect(log.hasSuffix("/audit.log"), "where the details are")
    #expect(cause == AutoUpdate.cause(.sha256))
    #expect(u.status.words.detail == line && u.status.words.more?.contains(log) == true, "the log and the cause are behind Details")
  }

  /// A request file is anyone's to write: it runs the check the timer would, backoff included. Only the owner's click retries a failure.
  @Test func aRequestFileDoesNotSkipTheBackoffOfAFailedRelease() throws {
    let r = try Rig()
    try r.publish(sha: String(repeating: "0", count: 64))
    let u = r.updater()
    u.tick()
    #expect(r.downloads.get() == 1)
    try Self.writeRequest(r, Self.fresh(r))
    u.tick()
    #expect(r.downloads.get() == 1, "the file was answered by a check, which honoured the one-day backoff")
    #expect(!FileManager.default.fileExists(atPath: Self.requestPath(r)))
    u.checkNow()
    u.queue.sync {}
    #expect(r.downloads.get() == 2, "the click retries")
  }

  /// After a rollback the week's pause holds for the timer; the owner's own press goes past it once, and a second failure pauses again.
  @Test func theOwnersPressLiftsThePauseOnceAndASecondFailurePausesAgain() throws {
    let r = try Rig()
    try r.publish()
    let first = r.updater(realSwap: true)
    r.driveToSwap(first)
    _ = r.runNewApp(healthy: false)  // never ready: rolled back
    let u = r.updater(version: "1.4.0", realSwap: true)
    u.tick()  // 1.5.0 is paused
    let downloads = r.downloads.get()
    r.clock.edit { $0 += AutoUpdate.checkEvery + 1 }
    u.tick()
    #expect(r.downloads.get() == downloads && r.audit().contains("skipped_version version=1.5.0"), "the automatic check skips it")
    r.spawns.set([])
    u.checkNow()
    u.queue.sync {}
    #expect(r.downloads.get() == downloads + 1, "the press goes on")
    r.driveToSwap(u)
    #expect(r.spawns.get().count == 1, "and goes in")
    _ = r.runNewApp(healthy: false)
    let after = r.updater(version: "1.4.0")
    after.tick()
    r.clock.edit { $0 += AutoUpdate.checkEvery + 1 }
    after.tick()
    #expect(r.downloads.get() == downloads + 1, "paused again")
  }

  // MARK: Update now

  /// One tick, 30 s on.
  static func step(_ r: Rig, _ u: AutoUpdater) {
    r.clock.edit { $0 += 30 }
    u.tick()
  }

  /// #1827: Update now while Main is mid-turn goes at once: the owner asked, so the grace window is skipped and the turn does not hold it. The
  /// owner's own hands still do (see GraceUpdateTests).
  @Test func updateNowWhileMainIsMidTurnPreparesAndSwapsWithoutWaitingForTheTurn() throws {
    let r = try Rig()
    try r.publish()
    r.busy.set(["main running"])  // a turn is running
    let u = r.updater(realSwap: true)
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    u.updateNow()
    u.queue.sync {}
    #expect(r.audit().contains("auto_update update_now version=1.5.0"))
    Self.step(r, u)  // the prepare: the turn does not hold it
    #expect(r.head() == r.b && r.log().contains("pnpm"), "the clone moves: \(u.status)\n\(r.audit())")
    Self.step(r, u)
    #expect(r.spawns.get().count == 1, "swapped, the turn still running: \(u.status)")
    #expect(!r.posts.get().contains(AutoUpdate.noticeLine("1.5.0")), "no 2-minute notice: the owner just asked")
  }

  /// The owner typing (keys in a client, or a message since the last look) still holds an Update now; one quiet look after it goes.
  @Test func updateNowWaitsWhileTheOwnerIsTyping() throws {
    let r = try Rig()
    try r.publish()
    r.busy.set(["main keys"])
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    Self.step(r, u)
    Self.step(r, u)
    #expect(r.head() == r.a, "keys in a client hold it")
    r.busy.set([])
    r.owner.set("2026-11-19T22:10:00Z")  // and they wrote
    Self.step(r, u)
    #expect(r.head() == r.a, "that look was not quiet: they wrote since the last one")
    Self.step(r, u)
    #expect(r.head() == r.b, "one quiet look since they wrote: now it prepares")
  }

  /// A forced wait does not go on for ever: after 2 hours it gives up, says so, and nothing was ever moved.
  @Test func aForcedUpdateThatNeverGetsQuietGivesUpAtTwoHoursWithNothingMoved() throws {
    let r = try Rig()
    try r.publish()
    r.busy.set(["main keys"])  // only the owner's own hands hold an Update now (#1827)
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    r.clock.edit { $0 += AutoUpdate.quietCap + 1 }
    u.tick()
    #expect(r.spawns.get().isEmpty && r.head() == r.a && r.branch() == "main" && !r.log().contains("pnpm"))
    #expect(u.status == .failed(line: AutoUpdate.busyLine("1.5.0", old: "1.4.0"), logPath: u.logPathForOwner))
    #expect(r.audit().contains("gave_up_waiting"))
  }

  @Test func updateNowGoesAheadWhenMainRunsOnTheSdkAndSaysSoFirst() throws {
    let r = try Rig()
    try r.publish()
    r.healthyNow.set(false)  // on the SDK this app has no Main of its own
    let u = r.updater(realSwap: true, hooks: { $0.sdkMainUp = { true } })
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<6 { Self.step(r, u) }
    #expect(r.spawns.get().count == 1, "the swap started")
    #expect(r.posts.get().last == AutoUpdate.sdkRestartLine, "\(r.posts.get())")
    if case .failed = u.status { Issue.record("failed: \(u.status)") }
  }

  /// A new version may be what repairs an agent that does not start: the owner's press goes on, the proof after the swap stays.
  @Test func updateNowGoesOnWhenTheAgentDoesNotRunAndTheServerAnswers() throws {
    let r = try Rig()
    try r.publish()
    r.healthyNow.set(false)
    r.mainCanRestart.set(false)
    try r.write(r.home + "/start-failed.json", #"{"commit":"\#(r.b)","at_ms":9999999999999,"reason":"no such column: cut"}"#)  // the new version's agent
    let u = r.updater(hooks: { $0.relayBuild = { "unknown" } })
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<6 { Self.step(r, u) }
    #expect(r.spawns.get().count == 1 && r.spawns.get().first?.contains("--health-wait") == true, "\(r.audit())")
    // the agent is still down with the new version: the way back, and the release is not paused for it
    let line = AutoUpdate.agentStillDownLine("1.5.0", old: "1.4.0")
    #expect(r.posts.get().last == line)
    #expect(u.status == .failed(line: line, logPath: u.logPathForOwner, cause: AutoUpdate.cause(.unhealthy, detail: "no such column: cut")))
    u.checkNow()
    u.queue.sync {}
    #expect(u.status.pendingVersion == "1.5.0", "offered again at once: \(u.status)")
  }

  // Pantheon 12-12: SDK Macs must auto-update; the helper check (mainCanRestart) and SdkProof after the swap keep it safe.
  @Test func theAutomaticUpdateGoesOnOnAnUpSdkMainWithoutThisAppsPaneHealth() throws {
    let r = try Rig()
    try r.publish()
    r.healthyNow.set(true)  // on the SDK the wiring's health is the helper's Main up and the bridge live on the relay
    let u = r.updater(hooks: { $0.sdkMainUp = { true } })
    for _ in 0..<12 {
      u.tick()
      r.clock.edit { $0 += 30 }
    }
    #expect(!r.spawns.get().isEmpty, "swapped")
    #expect(!r.audit().contains("not healthy itself"), "\(r.audit())")
    #expect(!r.posts.get().contains(AutoUpdate.sdkRestartLine), "the restart notice is for Update now only")
  }

  /// Review R1-5: an up SDK Main skips the health gate for no automatic update: the bridge must be live too, or the swap would go ahead
  /// and fail its proof afterwards.
  @Test func theAutomaticUpdateStillPostponesOnTheSdkWhenTheBridgeIsNotHealthy() throws {
    let r = try Rig()
    try r.publish()
    r.healthyNow.set(false)
    let u = r.updater(hooks: { $0.sdkMainUp = { true } })
    for _ in 0..<12 {
      u.tick()
      r.clock.edit { $0 += 30 }
    }
    #expect(r.spawns.get().isEmpty, "never swapped")
    #expect(r.audit().contains("postponed retry_s=1800 version=1.5.0 why=this app is not healthy itself"), "\(r.audit())")
  }

  @Test func updateNowStillStopsWhenThisAppIsNotHealthyAndTheServerDoesNotAnswer() throws {
    let r = try Rig()
    try r.publish()
    r.healthyNow.set(false)
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<6 { Self.step(r, u) }
    #expect(r.spawns.get().isEmpty, "the health gate is not skipped")
    #expect(r.head() == r.a && r.branch() == "main", "the code folder is back where it was")
    #expect(u.status == .failed(line: AutoUpdate.notConnectedLine, logPath: u.logPathForOwner))
    // "Check again" clears the failure and looks again (the update is still ready)
    r.healthyNow.set(true)
    u.checkNow()
    u.queue.sync {}
    if case .failed = u.status { Issue.record("still failed after Check again: \(u.status)") }
    #expect(u.status.pendingVersion == "1.5.0", "\(u.status)")
    // and the permission was not kept: typing holds it again
    r.busy.set(["main keys"])
    for _ in 0..<6 {
      r.clock.edit { $0 += 30 + AutoUpdate.postponeFor }
      u.tick()
    }
    #expect(r.spawns.get().isEmpty && r.head() == r.a, "busy still means waiting")
  }

  @Test func updateNowStillStopsWhenMainCouldNotComeBack() throws {
    let r = try Rig()
    try r.publish()
    r.mainCanRestart.set(false)
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<6 { Self.step(r, u) }
    #expect(r.spawns.get().isEmpty && r.head() == r.a)
    #expect(u.status == .failed(line: AutoUpdate.cannotRestartLine, logPath: u.logPathForOwner))
  }

  // MARK: one action

  /// App, clone, packages and agent in one action: the code folder moves to the release's commit and its packages install (prepare),
  /// the app is swapped (without waiting for the relay), and the new app restarts Main onto the release.
  @Test func oneUpdateMovesTheCloneInstallsPackagesSwapsTheAppAndRestartsTheAgent() throws {
    let r = try Rig()
    try r.publish()
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<4 { Self.step(r, u) }
    let next = r.runNewApp(healthy: true)
    #expect(r.head() == r.b, "the clone is on the release's commit")
    #expect(r.log().contains("pnpm"), "its packages were installed")
    #expect(r.log().contains("install B --from-release"), "the app was swapped")
    #expect(r.mainRestarts.get().first == r.b, "the agent is cold-restarted onto the release")
    next.tick()
    #expect(next.status == .done(version: "1.5.0"))
  }

  // MARK: the recorded clone

  /// The updater only ever uses the clone its hook names, and never writes a record of any clone itself. An unaccepted one raises the
  /// owner's card; nothing is downloaded or moved until they say yes.
  @Test func theRecordedCloneIsNeverRepointedByTheUpdater() throws {
    let r = try Rig()
    try r.publish()
    let record = r.root + "/userhome/Library/Application Support/app.talos.desktop/checkout"
    try FileManager.default.createDirectory(atPath: (record as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try Data("/home/alex/talos-recorded\n".utf8).write(to: URL(fileURLWithPath: record))
    let offers = Box<[String]>([])
    let co = r.checkout
    let u = r.updater(hooks: { h in
      h.checkout = { nil }
      h.unacceptedClone = { co }
      h.offerClone = { c, _ in offers.edit { $0.append(c) } }
    })
    u.tick()
    u.checkNow()
    u.queue.sync {}
    #expect(r.downloads.get() == 0 && r.spawns.get().isEmpty && r.head() == r.a, "nothing moved without the owner's yes")
    #expect(!offers.get().isEmpty && offers.get().allSatisfy { $0 == co })
    #expect(u.status == .needsAllow(version: "1.5.0", clone: co))
    #expect(AutoUpdate.cloneNeedsOKLine(co).contains(co), "the clone is named")
    #expect(try String(contentsOfFile: record, encoding: .utf8) == "/home/alex/talos-recorded\n", "the record is as the owner left it")
  }
}
