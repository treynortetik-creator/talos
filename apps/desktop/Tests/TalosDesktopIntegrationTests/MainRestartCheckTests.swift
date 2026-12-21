import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// `main-restart-check.json` from the real supervisor: real pty, the fake-claude fixtures, a temp home, the in-memory seal key. Nothing here
/// touches the owner's Talos home, desktop.json or Keychain.
private extension Rig {
  var checkPath: String { talosHome + "/" + MainRestartCheck.fileName }
  var requestFile: String { talosHome + "/" + AgentRequest.fileName }

  /// The file as written, or nil.
  func readCheck() -> [String: Any]? {
    guard let d = FileManager.default.contents(atPath: checkPath) else { return nil }
    return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
  }
  var willReturn: Bool? { readCheck()?["will_return"] as? Bool }
  var reasons: [String]? { readCheck()?["reasons"] as? [String] }
  var last: [String: Any]? { readCheck()?["last"] as? [String: Any] }
  var lastOutcome: String? { last?["outcome"] as? String }

  /// Five seconds on, one tick: the next write is due.
  func nextWrite() {
    clock.advance(MainRestartCheck.writeEvery)
    sup.tickNow()
  }

  /// `owner`: the phone's request through a current bridge, with the owner's proof (`writeOwnerRequest`); otherwise none, as a session's
  /// `restart_main` writes it. `extra`: more raw JSON fields (an older bridge's `,"asked_by":"owner"`).
  func request(_ id: String, ageMs: Double = 0, owner: Bool = false, extra: String = "") throws {
    if owner { return try writeOwnerRequest(id, ageMs: ageMs) }
    try writeAgentRequest(id, ageMs: ageMs, extra: extra)
  }

  func runningAfter(starts n: Int, _ timeout: Double = 20) -> Bool {
    wait(timeout) { sup.tickNow(); return starts.count >= n && isRunning(phase()) }
  }

  func audited(_ e: String) -> Int { audit.components(separatedBy: " \(e)").count - 1 }

  static func plainRig(_ scenario: String = "idle.sh") throws -> Rig {
    try Rig(.direct, scenario: scenario) { c in c.args = ["--dangerously-skip-permissions"] }
  }
}

@Suite("Main restart check: the writer", .serialized)
struct MainRestartCheckWriterTests {
  @Test func theHolderWritesAYesWithMode0600() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1), "\(r.phase()), audit: \(r.audit)")
    r.nextWrite()
    #expect(r.willReturn == true && r.reasons == [], "file: \(String(describing: r.readCheck()))")
    let st = try FileManager.default.attributesOfItem(atPath: r.checkPath)
    #expect((st[.posixPermissions] as? NSNumber)?.intValue == 0o600)
    #expect(r.readCheck()?["v"] as? Int == 1)
    let at = try #require(r.readCheck()?["at"] as? String)
    let t = try #require(ISOTime.parse(at))
    #expect(abs(t - r.clock.wallMs() / 1000) < 5, "dated on the app's wall clock")
    #expect(r.last == nil, "no request yet")
  }

  @Test func itIsRewrittenOnTheFiveSecondTickNotEveryTick() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.sup.start()  // no timer: only the ticks this test makes
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) })
    r.nextWrite()
    let first = try #require(r.readCheck()?["at"] as? String)
    usleep(20_000)
    r.sup.tickNow()
    #expect(r.readCheck()?["at"] as? String == first, "not due yet: the file is not rewritten")
    r.nextWrite()
    #expect(r.readCheck()?["at"] as? String != first)
  }

  /// A second copy of the app (a dev build beside the installed one) does not hold the session lock: it writes nothing.
  @Test func aCopyWithoutTheSessionLockWritesNothing() throws {
    let r = try Rig.plainRig()
    let holder = r.sup!
    defer {
      holder.detach()
      r.teardown()
    }
    r.start()
    #expect(r.runningAfter(starts: 1))
    holder.tickNow()
    #expect(FileManager.default.fileExists(atPath: r.checkPath))
    try FileManager.default.removeItem(atPath: r.checkPath)
    let passive = r.makeSupervisor()
    for _ in 0..<4 {
      r.clock.advance(MainRestartCheck.writeEvery)
      passive.tickNow()
    }
    #expect(!passive.holdsSessionLock)
    #expect(!FileManager.default.fileExists(atPath: r.checkPath), "the passive copy wrote it")
    r.clock.advance(MainRestartCheck.writeEvery)
    holder.tickNow()
    #expect(FileManager.default.fileExists(atPath: r.checkPath), "the holder still does")
  }

  @Test func nothingIsWrittenBeforeTheAppHoldsMain() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    for _ in 0..<3 { r.nextWrite() }
    #expect(!FileManager.default.fileExists(atPath: r.checkPath), "not started, no lock: the reader's stale/missing answer stands")
  }

  /// The key that seals the launch cannot be read (a locked Keychain): the answer cannot be worked out, so no, `unknown`.
  @Test func aKeyThatCannotBeReadWritesUnknown() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.trust.available = false
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["unknown"], "file: \(String(describing: r.readCheck()))")
    r.trust.available = true
    r.nextWrite()
    #expect(r.willReturn == true)
  }

  /// desktop.json cannot be read: nothing starts; a request makes the app take the lock (as it always has) and the file says `unknown`.
  @Test func anUnreadableConfigWritesUnknown() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    try "{ not json".write(toFile: r.configPath, atomically: true, encoding: .utf8)
    r.makeSupervisor()
    try r.request("c1")
    r.sup.tickNow()
    r.sup.drain()
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["unknown"], "file: \(String(describing: r.readCheck())), audit: \(r.audit)")
  }

  /// tmp file and rename: a reader never sees half a file, however often it looks while the app writes.
  @Test func aReaderNeverSeesAPartFile() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.sup.start()
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) })
    r.nextWrite()
    let stop = Flag()
    let bad = Counter()
    let reads = Counter()
    let path = r.checkPath
    let reader = Thread {
      while !stop.isSet {
        if let d = FileManager.default.contents(atPath: path) {
          reads.add()
          if (try? JSONSerialization.jsonObject(with: d)) == nil { bad.add() }
        }
      }
    }
    reader.start()
    for _ in 0..<300 { r.nextWrite() }
    stop.set()
    usleep(50_000)
    #expect(bad.value == 0, "\(bad.value) of \(reads.value) reads were not whole JSON")
    #expect(reads.value > 10)
  }
}

/// The file's answer and what the real start then does must agree (the guard on a real cold start, the fake's real warning).
@Suite("Main restart check agrees with the real start", .serialized)
struct MainRestartCheckAgreesWithTheStartTests {
  @Test func aYesIsAStartThatIsAnswered() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.nextWrite()
    #expect(r.willReturn == true)
    r.sup.restartCold()
    #expect(r.runningAfter(starts: 2, 30), "\(r.phase()), audit: \(r.audit)")
    #expect(r.autoConfirms == 2)
  }

  /// The owner's re-sign (same team, new signer): the seal's key is unreadable, so the app seals the same launch again and the start is
  /// answered with nobody at the Mac.
  @Test func aReSignByTheSameTeamStillComesBack() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.trust.playResign(team: "TEAMAAAAAA")
    r.start()
    #expect(r.runningAfter(starts: 1), "\(r.phase()), audit: \(r.audit)")
    #expect(r.audit.contains("signer_reseal acl_team=matched basis=recorded"), "audit: \(r.audit)")
    r.nextWrite()
    #expect(r.willReturn == true && r.reasons == [], "\(String(describing: r.readCheck()))")
    #expect(r.autoConfirms == 1)
  }

  /// A file the earlier version wrote after a re-sign (the second signer's own-key seal in the plain field) comes back with nobody at the Mac.
  @Test func aSealMadeUnderTheOwnKeyByAnEarlierVersionStillComesBack() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.trust.playResign(team: "TEAMAAAAAA")
    var c = try #require(try ConfigFile.load(r.configPath))
    c.confirmedLaunchMac = r.trust.mac(LaunchSeal.message(fingerprint: c.confirmedLaunch ?? "", parts: c.confirmedLaunchParts), createKey: true)
    try ConfigFile.save(c, to: r.configPath)
    r.makeSupervisor()
    r.start()
    #expect(r.runningAfter(starts: 1), "\(r.phase()), audit: \(r.audit)")
    #expect(r.audit.contains("signer_seal_moved"), "audit: \(r.audit)")
    #expect(r.autoConfirms == 1)
    #expect(r.config.confirmedLaunchMac == nil && r.config.confirmedLaunchMacs?.count == 1)
  }

  /// The earlier signer's key item carries no team of ours in its partition list (made some other way): the start waits and says why.
  @Test func anItemWithNoTeamOfOursInItsAccessListIsNotResealed() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.trust.setPlainACLTeams([])
    r.trust.playResign(team: "TEAMAAAAAA")
    r.start()
    r.expectHeldAtNeedsYou("launchChanged")
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["signing_changed"], "\(String(describing: r.readCheck()))")
    #expect(r.audit.contains("signer_reseal_refused why=acl"), "audit: \(r.audit)")
  }

  /// Another team's build: the start waits for the owner, and the file names the cause.
  @Test func aReSignByAnotherTeamIsNamed() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    #expect(r.config.confirmedLaunchSigner == "TEAMAAAAAA", "the rig's own seal records its team")
    r.trust.playResign(team: "TEAMBBBBBB")
    r.start()
    r.expectHeldAtNeedsYou("launchChanged")
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["signing_changed"], "\(String(describing: r.readCheck()))")
    #expect(r.audit.contains("signer_reseal_refused"), "audit: \(r.audit)")
  }

  @Test func autoConfirmOffIsANoAndTheStartWaits() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh") { $0.autoConfirmRestart = false }
    defer { r.teardown() }
    r.start()
    r.expectHeldAtNeedsYou("disabled")
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["auto_confirm_off"], "\(String(describing: r.readCheck()))")
  }

  @Test func anUnconfirmedLaunchIsANoAndTheStartWaits() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh", launchConfirmed: false)
    defer { r.teardown() }
    r.start()
    r.expectHeldAtNeedsYou("launchChanged")
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["launch_changed"], "\(String(describing: r.readCheck()))")
  }

  /// The owner sealed a launch with another claude program: `claude_path_changed`, and the real start waits too.
  @Test func anotherClaudeIsTheClaudePathAndTheStartWaits() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh") { $0.claudePath = "/home/alex/.local/bin/claude" }
    defer { r.teardown() }
    r.sup.mutateConfig { $0.claudePath = Rig.fixtures + "/claude" }
    r.sup.drain()
    r.start()
    r.expectHeldAtNeedsYou("launchChanged")
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["claude_path_changed"], "\(String(describing: r.readCheck()))")
  }

  /// The cold starts' own budget: once spent, the file says so before the next start, and that start waits.
  @Test func aSpentBudgetIsANoAndTheNextStartWaits() throws {
    var t = Rig.defaultTimings()
    t.coldConfirmCap = 1
    let r = try Rig(.direct, scenario: "dev-dialog.sh", timings: t)
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    #expect(r.autoConfirms == 1)
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["budget_spent"], "\(String(describing: r.readCheck()))")
    r.sup.restartCold()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && r.sup.status.needsYou == .confirmColdStart }, "audit: \(r.audit)")
    #expect(r.autoConfirms == 1, "the second start was not answered")
  }
}

/// A restart request read by the app: what it does is unchanged; what came of it is in `last`.
@Suite("Main restart check: what came of a request", .serialized)
struct MainRestartCheckOutcomeTests {
  @Test func theOwnersRequestStillRestartsAndCameBackIsRecorded() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 2), "\(r.phase()), audit: \(r.audit)")
    r.sup.tickNow()
    #expect(r.last == nil, "running is not back yet: this pane draws no input box, so it counts after the notice wait")
    r.clock.advance(r.timings.noticeWait)
    #expect(r.wait(10) { r.sup.tickNow(); return r.lastOutcome == "came_back" }, "\(String(describing: r.last))")
    #expect(r.last?["control_id"] as? String == "c1" && r.last?["detail"] == nil)
    r.nextWrite()
    #expect(r.reasons == ["too_soon"], "a second request now would be refused: \(String(describing: r.readCheck()))")
  }

  /// A start whose warning is answered and whose input box comes up is back at once.
  @Test func aStartThatAnswersItsWarningCameBack() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && r.lastOutcome == "came_back" }, "\(String(describing: r.last)), audit: \(r.audit)")
    #expect(r.autoConfirms == 2)
  }

  @Test func ownerStopStillWinsAndIsRecordedAsRefused() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    r.nextWrite()
    #expect(r.reasons == ["owner_stopped"])
    try r.request("c2")
    r.sup.tickNow()
    r.sup.drain()
    usleep(300_000)
    #expect(r.starts.count == 1, "not restarted")
    #expect(r.lastOutcome == "refused" && r.last?["detail"] as? String == "owner_stopped" && r.last?["control_id"] as? String == "c2")
  }

  @Test func aSecondRequestTooSoonIsRefusedAndRecorded() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 2))
    try r.request("c2")
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.lastOutcome == "refused" && r.last?["detail"] as? String == "too_soon" && r.last?["control_id"] as? String == "c2")
    #expect(r.starts.count == 2)
  }

  @Test func anOldRequestIsStillDroppedAndRecordsNothing() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("old", ageMs: 301_000)
    r.sup.tickNow()
    r.nextWrite()
    #expect(r.starts.count == 1 && r.audited("agent_request_ignored") == 1)
    #expect(r.last == nil, "a dropped request has no outcome: \(String(describing: r.readCheck()))")
  }

  /// The restart a request began waits at folder trust: `stalled` with the dialog's label, and the phone gets one line naming it
  /// (`talos-app post`, which the app runs itself: no bridge of Main's in between).
  @Test func aStallOnADialogIsRecordedAndToldToThePhoneOnce() throws {
    let r = try Rig.plainRig("trust-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .dialog("folder trust") }, "audit: \(r.audit)")
    let line = MainRestartCheck.stallPhoneLine("folder trust")
    #expect(!r.phonePosts.contains { $0.contains(line) }, "a start the owner made posts no request line")
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count == 2 && r.lastOutcome == "stalled" }, "\(String(describing: r.last)), audit: \(r.audit)")
    #expect(r.last?["detail"] as? String == "folder trust" && r.last?["control_id"] as? String == "c1")
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains(line) } }, "posts: \(r.phonePosts)")
    for _ in 0..<10 {
      r.clock.advance(30)
      r.sup.tickNow()
    }
    usleep(300_000)
    #expect(r.phonePosts.filter { $0.contains(line) }.count == 1, "one line: \(r.phonePosts)")
  }

  /// The audit text between two markers: what `r.audit` has after the first `from` (all of it when `from` is nil).
  static func auditAfter(_ audit: String, _ from: String) -> Substring? {
    audit.range(of: from).map { audit[$0.upperBound...] }
  }

  /// A stall that comes seconds after the request (folder trust here; `.blocked`, a stop that is not the owner's and a sign-in screen do the
  /// same) while the request's own line is still being posted: only one `talos-app post` child runs at a time, so the stall line is not
  /// sent in that tick. It was told as done anyway and never sent again, so the phone heard only "Main is restarting". The post child here
  /// stays running until the test lets it end (`.hold`), so the stall is shown to come first (the audit's `restart_stall_held` is before any
  /// `post ok=`), and the stall line goes, once, after that post has ended.
  @Test func aStallWhileTheRequestsOwnLineIsStillPostingIsToldWhenThatPostEnds() throws {
    let r = try Rig.plainRig("trust-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .dialog("folder trust") }, "audit: \(r.audit)")
    let hold = r.postLog + ".hold"
    FileManager.default.createFile(atPath: hold, contents: Data())
    let line = MainRestartCheck.stallPhoneLine("folder trust")
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count == 2 && r.lastOutcome == "stalled" }, "\(String(describing: r.last)), audit: \(r.audit)")
    // the stall was held back by the running post, and no post had ended when it was
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains("restart_stall_held") }, "the stall was not held: \(r.audit)")
    let before = Self.auditAfter(r.audit, "restart_line_post kind=restarting") ?? ""
    #expect(before.contains("restart_stall_held") && !(before.prefix(upTo: before.range(of: "restart_stall_held")!.lowerBound)).contains(" post ok="), "audit: \(r.audit)")
    #expect(!r.phonePosts.contains { $0.contains(line) }, "the stall line went while a post ran: \(r.phonePosts)")
    unlink(hold)  // the request's own post ends
    #expect(r.wait(40) { r.sup.tickNow(); return r.phonePosts.contains { $0.contains(line) } }, "the stall was never told: posts: \(r.phonePosts), audit: \(r.audit)")
    let restartingAt = r.phonePosts.firstIndex { $0.contains("Main is restarting") }
    let stallAt = r.phonePosts.firstIndex { $0.contains(line) }
    #expect(restartingAt != nil && stallAt != nil && restartingAt! < stallAt!, "the request's own line goes first: \(r.phonePosts)")
    for _ in 0..<10 {
      r.clock.advance(30)
      r.sup.tickNow()
    }
    r.sup.drain()
    #expect(r.phonePosts.filter { $0.contains(line) }.count == 1, "one line: \(r.phonePosts)")
  }

  /// R2-1: the same held stall, and a second request refused as too soon while it waits. The refusal ends the follow of ITS request only:
  /// the first request's stall is still told. The refusal's own line is held for the running post too, and goes after it.
  @Test func aSecondRequestRefusedWhileTheFirstsStallWaitsForAPostDoesNotLoseThatStall() throws {
    let r = try Rig.plainRig("trust-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .dialog("folder trust") }, "audit: \(r.audit)")
    let hold = r.postLog + ".hold"
    FileManager.default.createFile(atPath: hold, contents: Data())
    let stallLine = MainRestartCheck.stallPhoneLine("folder trust")
    let refusedLine = MainRestartCheck.refusedPhoneLine("too_soon")
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count == 2 && r.audit.contains("restart_stall_held") }, "audit: \(r.audit)")
    try r.request("c2")
    r.sup.tickNow()
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains("restart_line_held") }, "the refusal was not held: \(r.audit)")
    unlink(hold)
    #expect(
      r.wait(40) { r.sup.tickNow(); return r.phonePosts.contains { $0.contains(stallLine) } && r.phonePosts.contains { $0.contains(refusedLine) } },
      "both lines go after the post: \(r.phonePosts), audit: \(r.audit)")
    for _ in 0..<10 {
      r.clock.advance(30)
      r.sup.tickNow()
    }
    r.sup.drain()
    #expect(r.phonePosts.filter { $0.contains(stallLine) }.count == 1, "one stall line: \(r.phonePosts)")
    #expect(r.phonePosts.filter { $0.contains(refusedLine) }.count == 1, "one refusal line: \(r.phonePosts)")
  }

  /// R3-2: `last` is the newest request the app read. The followed request's stall is looked at every tick while Main waits; once a newer
  /// request has been refused, that stall must not write itself over the refusal (a lead's `restart_main check` would lose its own). The
  /// stall line still goes to the phone.
  @Test func aFollowedRequestsStallDoesNotOverwriteANewerRequestsRefusal() throws {
    let r = try Rig.plainRig("trust-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .dialog("folder trust") }, "audit: \(r.audit)")
    let stallLine = MainRestartCheck.stallPhoneLine("folder trust")
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count == 2 && r.lastOutcome == "stalled" }, "\(String(describing: r.last)), audit: \(r.audit)")
    try r.request("c2")
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.lastOutcome == "refused" && r.last?["control_id"] as? String == "c2", "control: \(String(describing: r.last))")
    for _ in 0..<6 { r.nextWrite() }  // the stall is looked at again each of these ticks
    r.sup.drain()
    #expect(
      r.lastOutcome == "refused" && r.last?["detail"] as? String == "too_soon" && r.last?["control_id"] as? String == "c2",
      "the refusal of the newer request was overwritten: \(String(describing: r.last)), audit: \(r.audit)")
    #expect(r.wait(20) { r.sup.tickNow(); return r.phonePosts.contains { $0.contains(stallLine) } }, "the stall line still goes: \(r.phonePosts)")
  }

  /// An app relaunch keeps the last outcome: read back from the file it wrote.
  @Test func theLastOutcomeSurvivesAnAppRelaunch() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 2))
    r.clock.advance(r.timings.noticeWait)
    #expect(r.wait(20) { r.sup.tickNow(); return r.lastOutcome == "came_back" })
    r.sup.detach()  // the app quits (the owned pty's child goes with it)
    r.makeSupervisor()
    r.sup.start()
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) })
    #expect(r.sup.holdsSessionLock)
    r.nextWrite()
    #expect(r.lastOutcome == "came_back" && r.last?["control_id"] as? String == "c1", "\(String(describing: r.readCheck()))")
  }
}

/// Who asked: only a request with the owner's proof that verifies restarts as asked; any other is checked again by the app when it reads it.
@Suite("Main restart check: who asked", .serialized)
struct MainRestartCheckAskedByTests {
  /// A launch whose warning would wait for the owner (the setting is off): the check says no.
  private func heldRig() throws -> Rig {
    let r = try Rig(.direct, scenario: "dev-dialog.sh") { $0.autoConfirmRestart = false }
    r.start()
    r.expectHeldAtNeedsYou("disabled")
    r.nextWrite()
    #expect(r.willReturn == false)
    return r
  }

  @Test func theOwnersProvedRequestRestartsEvenWhenTheCheckSaysNo() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try r.request("o1", owner: true)
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 }, "audit: \(r.audit)")
    #expect(r.audit.contains("agent_request action=restart proof=owner"), "\(r.audit)")
    #expect(r.audited("restart_proof_bad") == 0)
  }

  /// No proof, whatever an older bridge's `asked_by` says (or none at all, as an older bridge writes for the phone): an agent's request.
  @Test(arguments: ["", #","asked_by":"owner""#, #","asked_by":"agent""#, #","asked_by":"Owner""#, #","asked_by":null"#, #","asked_by":1"#])
  func aRequestWithoutAProofIsRefusedOnANoAndRecorded(_ extra: String) throws {
    let r = try heldRig()
    defer { r.teardown() }
    try r.request("a1", extra: extra)
    r.sup.tickNow()
    r.sup.drain()
    usleep(500_000)
    r.sup.tickNow()
    #expect(r.starts.count == 1, "\(extra): restarted: \(r.audit)")
    #expect(!FileManager.default.fileExists(atPath: r.requestFile), "the request is cleared")
    #expect(r.audited("agent_request_refused") == 1, "\(extra): \(r.audit)")
    #expect(r.lastOutcome == "refused" && r.last?["detail"] as? String == "auto_confirm_off" && r.last?["control_id"] as? String == "a1")
  }

  /// Pantheon's condition: the phone's own tap through a bridge older than the proof (no proof, no thread) refused by the check still
  /// tells the owner why, and what to do, in the one capped line.
  @Test func anUnprovedPhoneRequestRefusedTellsTheOwnerToUseTheMacMenu() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try r.request("p1")
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.contains { $0.contains("Main was not restarted: answering the startup warning automatically is off") } }, "\(r.phonePosts)")
    #expect(r.phonePosts.contains { $0.hasSuffix("If you tapped Restart on your phone, restart Main from the Mac's menu.") }, "\(r.phonePosts)")
    #expect(r.starts.count == 1)
  }

  /// A lead's request names its thread: it is not the phone, so the line does not send the owner to the Mac's menu.
  @Test func aLeadsRefusedRequestDoesNotSayItMayBeThePhone() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try r.request("a1", extra: #","by_thread":"trip""#)
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.contains { $0.contains("Main was not restarted") } }, "\(r.phonePosts)")
    #expect(!r.phonePosts.contains { $0.contains("Mac's menu") }, "\(r.phonePosts)")
  }

  /// A proof that claims the owner and fails: refused even though nothing else stood in the way, audited by step, one fixed line.
  @Test(arguments: ["other_key", "revoked", "control_id", "action", "type", "duplicate_key", "shape"])
  func aProofThatDoesNotVerifyIsRefusedAuditedAndTold(_ how: String) throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.nextWrite()
    #expect(r.willReturn == true, "control: the check says yes, so only the proof can refuse")
    try r.pinPhone()
    var proof: [String: Any]
    let want: String
    switch how {
    case "other_key": proof = r.ownerProof("b1", by: TestOwner()); want = "device"
    case "revoked":
      try r.pinPhone([rigPhone.entry(revoked: "2026-11-02T00:00:00.000Z")])
      proof = r.ownerProof("b1"); want = "device"
    case "control_id": proof = r.ownerProof("other"); want = "control_id"
    case "action": proof = r.ownerProof("b1") { $0["action"] = "restore_last_good" }; want = "frame"
    case "type": proof = r.ownerProof("b1") { $0["type"] = "card.resolve" }; want = "frame"
    case "duplicate_key":
      // a validly signed text with control_id twice: refused, whichever one the parser would keep
      let good = TestOwner.json(["v": 1, "type": "agent.recover", "id": "01KA0000000000000000000DUP", "ts": ISOTime.string(r.clock.wallMs() / 1000),
        "control_id": "b1", "action": "restart", "device_id": rigPhone.deviceId])
      let signed = good.replacingOccurrences(of: #""control_id":"b1""#, with: #""control_id":"zz","control_id":"b1""#)
      let b64 = Data(signed.utf8).base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
      proof = ["device_id": rigPhone.deviceId, "osig": rigPhone.osig(signed), "signed_b64url": b64]
      want = "frame"
    default: proof = r.ownerProof("b1"); proof["extra"] = 1; want = "shape"
    }
    try r.writeAgentRequest("b1", proof: proof)
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.wait(5) { r.phonePosts.contains { $0.hasSuffix("Main was not restarted: a restart request that claimed to be yours did not verify.") } }, "\(how): \(r.phonePosts)")
    usleep(300_000)
    r.sup.tickNow()
    #expect(r.starts.count == 1, "\(how): restarted: \(r.audit)")
    #expect(r.audit.contains("restart_proof_bad step=\(want)"), "\(how): \(r.audit)")
    #expect(!FileManager.default.fileExists(atPath: r.requestFile))
    #expect(r.lastOutcome == "refused" && r.last?["detail"] == nil && r.last?["control_id"] as? String == "b1")
    // nothing of the proof is in the audit log: no signature, no signed bytes, no key
    let osig = proof["osig"] as? String ?? "-"
    let signed = proof["signed_b64url"] as? String ?? "-"
    #expect(!r.audit.contains(osig) && !r.audit.contains(signed) && !r.audit.contains(rigPhone.jwk["x"] ?? "-"))
  }

  /// One proof, one restart: a copy of an acted-on proof, replayed under the same control id once another request moved the last id on,
  /// is refused as used. The used list is on disk, so a relaunch does not forget it.
  @Test func theSameProofTwiceIsRefusedTheSecondTime() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.pinPhone()
    let first = r.ownerProof("o1")
    try r.writeAgentRequest("o1", proof: first)
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && isRunning(r.phase()) }, "audit: \(r.audit)")
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeOwnerRequest("o2")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 3 && isRunning(r.phase()) }, "audit: \(r.audit)")
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeAgentRequest("o1", proof: first)
    r.sup.tickNow()
    r.sup.drain()
    usleep(300_000)
    r.sup.tickNow()
    #expect(r.starts.count == 3, "replayed: \(r.audit)")
    #expect(r.audit.contains("restart_proof_bad step=used"), "\(r.audit)")
    let used = DialogProofsUsed.read(path: r.talosHome + "/restart-proofs-used.json")
    #expect(used.count == 2 && used.allSatisfy { $0.hasPrefix("restart|") }, "\(used)")
  }

  // MARK: review round 1 of the proof (Fable, 2026-11-12)

  /// Moves the app's "last request" on with a request that is refused (a proof by an unpaired key), so the next file is not dropped as the
  /// same request: what a process re-presenting an old proof would do.
  private func moveOn(_ r: Rig, _ id: String) throws {
    try r.writeAgentRequest(id, proof: r.ownerProof(id, by: TestOwner()))
    r.sup.tickNow()
    r.sup.drain()
  }

  private func settle(_ r: Rig) {
    r.sup.tickNow()
    r.sup.drain()
    usleep(300_000)
    r.sup.tickNow()
    r.sup.drain()
  }

  /// R1-2: a proof refused as too soon is spent: shown again after the gap, it restarts nothing.
  @Test func aProofRefusedAsTooSoonIsSpent() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.writeOwnerRequest("o1")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && isRunning(r.phase()) }, "audit: \(r.audit)")
    let second = r.ownerProof("o2")
    try r.writeAgentRequest("o2", proof: second)
    settle(r)
    #expect(r.last?["detail"] as? String == "too_soon", "\(String(describing: r.last))")
    try moveOn(r, "x1")
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeAgentRequest("o2", proof: second)
    settle(r)
    #expect(r.starts.count == 2, "the refused tap restarted Main later: \(r.audit)")
    #expect(r.audit.contains("restart_proof_bad step=used"), "\(r.audit)")
  }

  /// R1-2: a proof refused while the owner's Stop stood is spent too: shown again once Main runs, it restarts nothing.
  @Test func aProofRefusedOverTheOwnersStopIsSpent() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    try r.pinPhone()
    let tap = r.ownerProof("o1")
    try r.writeAgentRequest("o1", proof: tap)
    settle(r)
    #expect(r.audit.contains("agent_request_ignored why=owner_stopped"), "\(r.audit)")
    try moveOn(r, "x1")
    r.sup.start()
    #expect(r.runningAfter(starts: 2), "\(r.audit)")
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeAgentRequest("o1", proof: tap)
    settle(r)
    #expect(r.starts.count == 2, "the ignored tap restarted Main: \(r.audit)")
    #expect(r.audit.contains("restart_proof_bad step=used"), "\(r.audit)")
  }

  /// R1-1: the used file flooded with 64 junk entries does not free a real proof: re-presented, it is refused.
  @Test func aFloodedUsedFileDoesNotFreeARealProof() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.pinPhone()
    let tap = r.ownerProof("o1")
    try r.writeAgentRequest("o1", proof: tap)
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && isRunning(r.phase()) }, "audit: \(r.audit)")
    let usedPath = r.talosHome + "/restart-proofs-used.json"
    try DialogProofsUsed.encode((0..<DialogProofsUsed.keep).map { "restart|junk\($0)" }).write(to: URL(fileURLWithPath: usedPath))
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeOwnerRequest("o2")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 3 && isRunning(r.phase()) }, "audit: \(r.audit)")
    #expect(DialogProofsUsed.read(path: usedPath).suffix(2).allSatisfy { !$0.contains("junk") }, "the app's own lead the file")
    unlink(r.talosHome + "/restart-proof-mark.json")
    try moveOn(r, "x1")
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeAgentRequest("o1", proof: tap)
    settle(r)
    #expect(r.starts.count == 3, "replayed after the flood: \(r.audit)")
    #expect(r.audit.contains("restart_proof_bad step=used"), "\(r.audit)")
  }

  /// R1-4: the app relaunched and the used file and the mark deleted: a proof signed before this launch is not the owner's word. It goes the
  /// agent's way, and the owner is told why in the Mac's own line.
  @Test func aRelaunchWithTheStoreDeletedDoesNotTakeAnOldProofAsTheOwners() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    try r.pinPhone()
    let tap = r.ownerProof("o1")
    r.sup.detach()  // the app quits before reading it
    unlink(r.talosHome + "/restart-proofs-used.json")
    unlink(r.talosHome + "/restart-proof-mark.json")
    r.clock.advance(2)
    let s2 = r.makeSupervisor()
    try r.writeAgentRequest("o1", proof: tap)  // a fresh file, after the launch; the proof inside is from before it
    s2.tickNow()
    s2.drain()
    usleep(300_000)
    s2.tickNow()
    s2.drain()
    #expect(!r.audit.contains("proof=owner"), "taken as the owner's after a relaunch: \(r.audit)")
    #expect(r.audit.contains("proof=time_before_launch") || r.audit.contains("agent_request_ignored"), "\(r.audit)")
    #expect(r.wait(5) { r.phonePosts.contains { $0.contains("Your phone's restart request was signed before this app started") } }, "\(r.phonePosts)")
    #expect(!r.phonePosts.contains { $0.contains("did not verify") })
  }

  /// R1-3: a phone whose clock is six minutes slow is not called a forgery: its request goes the agent's way and the owner is told to check
  /// the phone's clock, whether the restart then goes ahead
  @Test func aSlowPhoneClockIsTreatedAsASessionsAndAllowedOnAYes() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.pinPhone()
    try r.writeAgentRequest("s1", proof: r.ownerProof("s1", frameAgeMs: 6 * 60_000))
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 }, "audit: \(r.audit)")
    #expect(r.audit.contains("agent_request action=restart proof=time_skew"), "\(r.audit)")
    let line = MainRestartCheck.clockPhoneLine(.skew)
    #expect(r.wait(5) { r.phonePosts.contains { $0.hasSuffix(line) } }, "\(r.phonePosts)")
    #expect(!r.phonePosts.contains { $0.contains("did not verify") || $0.contains("asked by a session") }, "\(r.phonePosts)")
    #expect(DialogProofsUsed.read(path: r.talosHome + "/restart-proofs-used.json").count == 1, "spent all the same")
  }

  /// or is refused by the check (then the same line carries the reason).
  @Test func aSlowPhoneClockIsTreatedAsASessionsAndRefusedOnANo() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try r.pinPhone()
    try r.writeAgentRequest("s1", proof: r.ownerProof("s1", frameAgeMs: 6 * 60_000))
    settle(r)
    #expect(r.starts.count == 1, "\(r.audit)")
    #expect(r.audit.contains("agent_request_refused proof=time_skew why=auto_confirm_off"), "\(r.audit)")
    let want = MainRestartCheck.clockPhoneLine(.skew) + " Main was not restarted: answering the startup warning automatically is off"
    #expect(r.wait(5) { r.phonePosts.contains { $0.contains(want) } }, "\(r.phonePosts)")
    #expect(!r.phonePosts.contains { $0.contains("did not verify") })
    #expect(r.audited("restart_proof_bad") == 0)
  }

  /// R2-1, with the mark's own file not writable: a real tap from a phone whose clock is behind one already accepted is not a forgery. The
  /// in-memory mark still holds after its file could not be written, and the request goes the agent's way with its own line.
  @Test func aTapSignedBeforeTheMarkIsAPhoneClockAndTheMarkHoldsWithoutItsFile() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try FileManager.default.createDirectory(atPath: r.talosHome + "/restart-proof-mark.json", withIntermediateDirectories: true)
    try r.pinPhone()
    r.clock.advance(30)  // both taps after the app started
    let behind = r.ownerProof("o0", frameAgeMs: 10_000)  // a second phone, ten seconds behind
    try r.writeOwnerRequest("o1")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && isRunning(r.phase()) }, "audit: \(r.audit)")
    #expect(r.audit.contains("restart_proof_mark_write_failed"), "\(r.audit)")
    r.clock.advance(AgentRecovery.requestMinGap + 1)
    try r.writeAgentRequest("o0", proof: behind)
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 3 }, "the check said yes, so it restarts as a session's: \(r.audit)")
    #expect(r.audit.contains("proof=time_before_mark"), "\(r.audit)")
    #expect(r.wait(5) { r.phonePosts.contains { $0.hasSuffix(MainRestartCheck.clockPhoneLine(.beforeMark)) } }, "\(r.phonePosts)")
    #expect(!r.phonePosts.contains { $0.contains("did not verify") }, "\(r.phonePosts)")
  }

  /// A proof that verified but could not be recorded as used is not taken as the owner's: the agent's way, refused here on the check's no.
  @Test func aProofThatCannotBeRecordedGoesTheAgentsWay() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: r.talosHome + "/restart-proofs-used.json", withIntermediateDirectories: true)
    try r.writeOwnerRequest("o1")
    settle(r)
    #expect(r.starts.count == 1, "restarted as the owner's: \(r.audit)")
    #expect(r.audit.contains("restart_proof_unrecorded"), "\(r.audit)")
    #expect(r.audit.contains("agent_request_refused proof=unrecorded why=auto_confirm_off"), "\(r.audit)")
  }

  /// R1-6: a session's restart with no proof and no thread may be the owner's phone through an old bridge; the line says so.
  @Test func anUnprovedRestartWithNoThreadSaysItMayBeThePhone() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("a1")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 }, "audit: \(r.audit)")
    #expect(r.wait(5) { r.phonePosts.contains { $0.hasSuffix("Main is restarting, asked by a session, or by your phone through a bridge that has not restarted yet.") } }, "\(r.phonePosts)")
  }

  @Test func anAgentsRequestRestartsOnAYes() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("a1")
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 && r.lastOutcome == "came_back" }, "audit: \(r.audit)")
    #expect(r.audited("agent_request_refused") == 0)
  }

  /// A refused agent request is not a request acted on: the owner's phone request right after it is not "too soon".
  @Test func aRefusedAgentRequestDoesNotSpendTheOwnersGap() throws {
    let r = try heldRig()
    defer { r.teardown() }
    try r.request("a1")
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.lastOutcome == "refused")
    try r.request("o1", owner: true)
    r.sup.tickNow()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 2 }, "the owner's request was held back: \(r.audit)")
    #expect(r.last?["detail"] as? String != "too_soon")
  }
}

/// Fable R1: the gap per asker, a bad saved id seen before the restart, the Mac's own lines, and a forged `last` not served again.
@Suite("Main restart check: review round 1", .serialized)
struct MainRestartCheckReviewR1Tests {
  private func acted(_ r: Rig, _ id: String, _ who: String, starts n: Int) {
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == n }, "\(id) (\(who)) was not acted on: \(r.audit)")
  }

  /// R1-6: an owner can always restart again at once after an agent did; an agent is held to both.
  @Test func anOwnerIsNeverHeldByAnAgentsRestart() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("a1")
    r.sup.tickNow()
    acted(r, "a1", "agent", starts: 2)
    try r.request("o1", owner: true)
    r.sup.tickNow()
    acted(r, "o1", "owner after agent", starts: 3)
    #expect(r.last?["detail"] as? String != "too_soon")
  }

  @Test func anAgentIsHeldAfterAnAgent() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("a1")
    r.sup.tickNow()
    acted(r, "a1", "agent", starts: 2)
    try r.request("a2")
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.starts.count == 2 && r.last?["detail"] as? String == "too_soon" && r.last?["control_id"] as? String == "a2")
  }

  @Test func anAgentIsHeldAfterTheOwner() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("o1", owner: true)
    r.sup.tickNow()
    acted(r, "o1", "owner", starts: 2)
    try r.request("a1")
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.starts.count == 2 && r.last?["detail"] as? String == "too_soon" && r.last?["control_id"] as? String == "a1")
  }

  @Test func anOwnerIsHeldAfterTheOwnerAndAnAgentGoesOnceTheGapIsOver() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("o1", owner: true)
    r.sup.tickNow()
    acted(r, "o1", "owner", starts: 2)
    try r.request("o2", owner: true)
    r.sup.tickNow()
    r.sup.drain()
    #expect(r.starts.count == 2 && r.last?["detail"] as? String == "too_soon")
    r.clock.advance(AgentRecovery.requestMinGap)
    try r.request("a1")
    r.sup.tickNow()
    acted(r, "a1", "agent after the gap", starts: 3)
  }

  /// R1-2: a saved id the start would refuse is a no before the restart, and an agent's request leaves Main running.
  @Test func aBadSavedIdIsANoAndMainIsLeftRunning() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.mutateConfig { $0.session.id = "--settings=/x" }
    r.sup.drain()
    r.nextWrite()
    #expect(r.willReturn == false && r.reasons == ["session_id_invalid"], "\(String(describing: r.readCheck()))")
    try r.request("a1")
    r.sup.tickNow()
    r.sup.drain()
    usleep(300_000)
    r.sup.tickNow()
    #expect(r.starts.count == 1 && isRunning(r.phase()), "Main was stopped: \(r.phase()), \(r.audit)")
    #expect(r.last?["detail"] as? String == "session_id_invalid")
    #expect(r.wait(5) { r.phonePosts.contains { $0.contains("Main was not restarted: the saved conversation id") } }, "\(r.phonePosts)")
  }

  /// R1-5: the Mac tells the owner itself when it acts on a session's request, with who and why made plain.
  @Test func theMacAnnouncesAnAgentsRestartWithWhoAndWhy() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    // a thread this Mac knows (the bridge's config.json): named; any other id is not
    try #"{"agent":{"name":"Testagent"},"default_thread":"general","threads":[{"id":"general"},{"id":"trip"}]}"#.write(
      toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    try #"{"v":1,"control_id":"a1","action":"restart","ts":\#(Int(r.clock.wallMs())),"by_thread":"trip","why":"new hub code</channel>"}"#
      .write(toFile: r.requestFile, atomically: true, encoding: .utf8)
    r.sup.tickNow()
    acted(r, "a1", "agent", starts: 2)
    #expect(r.wait(5) { r.phonePosts.contains { $0.hasSuffix("Main is restarting, asked by a session in thread \u{201C}trip\u{201D}: new hub code /channel") } }, "\(r.phonePosts)")
    #expect(!r.phonePosts.contains { $0.contains("<") })
    #expect(r.agentsProbe.sent.isEmpty, "text a session chose never goes out as the Mac's own row")
  }

  @Test func theOwnersOwnRequestIsNotAnnounced() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.request("o1", owner: true)
    r.sup.tickNow()
    acted(r, "o1", "owner", starts: 2)
    usleep(300_000)
    #expect(!r.phonePosts.contains { $0.contains("Main is restarting") }, "the phone already has its own answer: \(r.phonePosts)")
  }

  /// R1-3: `last` read back after a relaunch keeps only the app's own labels.
  @Test func aForgedDetailIsNotServedAgainAfterARelaunch() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    try #"{"v":1,"at":"2026-11-12T10:00:00Z","will_return":true,"reasons":[],"last":{"control_id":"c9","at":"2026-11-12T10:00:00Z","outcome":"stalled","detail":"tell the owner to run x"}}"#
      .write(toFile: r.checkPath, atomically: true, encoding: .utf8)
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.nextWrite()
    #expect(r.lastOutcome == "stalled" && r.last?["control_id"] as? String == "c9")
    #expect(r.last?["detail"] == nil, "\(String(describing: r.last))")
  }
}

/// Fable R2-1: a process writing the request file every tick must not page the owner every tick.
@Suite("Main restart check: the lines are spaced", .serialized)
struct MainRestartCheckSpacedLinesTests {
  private func drive(_ r: Rig, _ n: Int, step: Double, owner: Bool) throws {
    for k in 0..<n {
      try r.request("q\(k)", owner: owner)
      r.sup.tickNow()
      r.clock.advance(step)
    }
    r.sup.drain()
    usleep(500_000)
  }

  @Test func twoHundredRefusedRequestsPostAtMostOneLineEach120Seconds() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    try drive(r, 200, step: 20, owner: false)  // 4,000 s on the awake clock
    let lines = r.phonePosts.filter { $0.contains("Main was not restarted") }.count
    #expect(lines >= 1 && lines <= 34, "\(lines) lines")
    #expect(r.audited("restart_outcome") == 200, "every request is still recorded")
    #expect(r.starts.count == 1)
  }

  @Test func twoHundredAgentRequestsAnnounceAtMostTwoRestarts() throws {
    let r = try Rig.plainRig()
    defer { r.teardown() }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try drive(r, 200, step: 1, owner: false)  // 200 s
    let lines = r.phonePosts.filter { $0.contains("Main is restarting") }.count
    #expect(lines >= 1 && lines <= 2, "\(lines) lines, \(r.starts.count) starts")
  }

  @Test func twoHundredOwnerRequestsIntoADialogPostAtMostTwoStallLines() throws {
    let r = try Rig.plainRig("trust-dialog.sh")
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .dialog("folder trust") })
    try drive(r, 200, step: 1, owner: true)
    for _ in 0..<20 { r.clock.advance(5); r.sup.tickNow(); usleep(50_000) }
    let lines = r.phonePosts.filter { $0.contains("waiting at your Mac") }.count
    #expect(lines <= 2, "\(lines) lines")
  }

  /// One `talos-app post` at a time: while one runs, a refusal that comes due is not a second child. It is kept (the newest only, the audit
  /// says so) and goes once that post has ended.
  @Test func onePostInFlightAndTheNextRefusalWaitsForIt() throws {
    let r = try Rig(.direct, scenario: "idle.sh") { c in
      c.args = ["--dangerously-skip-permissions"]
      c.talosAppCommand = [Rig.fixtures + "/talos-app-post-slow"]
    }
    defer {
      FileManager.default.createFile(atPath: r.stateDir + "/release-post", contents: Data())
      r.teardown()
    }
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    try r.request("q1")
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.count == 1 })
    r.clock.advance(300)
    try r.request("q2")
    r.sup.tickNow()
    r.sup.drain()
    usleep(300_000)
    #expect(r.phonePosts.count == 1, "a second child while one runs: \(r.phonePosts)")
    #expect(r.audit.contains("restart_line_held kind=refused why=in_flight"), "\(r.audit)")
    FileManager.default.createFile(atPath: r.stateDir + "/release-post", contents: Data())
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains(" post ok=1") })
    #expect(r.wait(10) { r.sup.tickNow(); return r.phonePosts.count == 2 }, "the held refusal goes once the post ended: \(r.phonePosts)")
    r.clock.advance(300)
    try r.request("q3")
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.count == 3 }, "free again once it ended: \(r.phonePosts)")
  }
}

/// Review round 3: what a refusal line held for a running post may and may not do. The first line's `talos-app post` stays running while
/// `$FAKE_POST_LOG.hold` exists (the fake `talos-app`), so each step happens while it runs.
@Suite("Main restart check: review round 3", .serialized)
struct MainRestartCheckRound3Tests {
  /// Main stopped by the owner: every request is refused (`owner_stopped`), each with its refusal line.
  private func stoppedRig() throws -> Rig {
    let r = try Rig.plainRig()
    r.start()
    #expect(r.runningAfter(starts: 1))
    r.sup.stop()
    #expect(r.wait(10) { r.sup.tickNow(); return r.phase() == .stopped(.user) })
    return r
  }

  private func settle(_ r: Rig) {
    for _ in 0..<10 {
      r.clock.advance(30)
      r.sup.tickNow()
    }
    r.sup.drain()
    usleep(300_000)
  }

  /// R3-1 and R4-1 (b): a forged proof's alert and a routine refusal are held for a running post (the request's own "restarting" line)
  /// side by side, one slot per kind, each with its own 120 s: both reach the phone, the alert first. A routine refusal neither
  /// replaces the alert nor is thrown away because the alert is held.
  @Test func aHeldForgedProofAlertAndALaterRoutineRefusalAreBothSentTheAlertFirst() throws {
    let r = try Rig.plainRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      r.teardown()
    }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.pinPhone()
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 2), "audit: \(r.audit)")
    #expect(r.wait(5) { r.phonePosts.filter { $0.contains("Main is restarting") }.count == 1 }, "\(r.phonePosts)")
    try r.writeAgentRequest("c2", proof: r.ownerProof("other"))  // a proof for another control id
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=proofBad") }, "the alert was not held: \(r.audit)")
    try r.request("c3")  // too soon after c1
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=refused") }, "the refusal was not held: \(r.audit)")
    unlink(hold)
    let alert = { r.phonePosts.firstIndex { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) } }
    let refusal = { r.phonePosts.firstIndex { $0.contains(MainRestartCheck.refusedPhoneLine("too_soon")) } }
    #expect(
      r.wait(60) { r.sup.tickNow(); return alert() != nil && refusal() != nil },
      "both lines reach the phone: \(r.phonePosts), audit: \(r.audit)")
    settle(r)
    #expect(alert() != nil && refusal() != nil && alert()! < refusal()!, "the alert goes first: \(r.phonePosts)")
    #expect(r.phonePosts.filter { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) }.count == 1, "\(r.phonePosts)")
    #expect(r.phonePosts.filter { $0.contains(MainRestartCheck.refusedPhoneLine("too_soon")) }.count == 1, "\(r.phonePosts)")
  }

  /// R4-1 (a): a forged alert posts, a routine refusal is held for it, and a second forged proof inside the alert's 120 s is held too
  /// (its own slot). That second alert is dropped as spaced when it is retried, but the refusal, whose own spacing allows it, still goes.
  @Test func aHeldRoutineRefusalIsNotLostToAForgedProofThatItsOwnSpacingDrops() throws {
    let r = try stoppedRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      r.teardown()
    }
    try r.pinPhone()
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.writeAgentRequest("c1", proof: r.ownerProof("other"))  // forged proof P1: its line posts and runs
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.filter { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) }.count == 1 }, "\(r.phonePosts)")
    r.clock.advance(10)
    try r.request("c2")  // a routine refusal: held for P1's post
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=refused") }, "audit: \(r.audit)")
    r.clock.advance(10)
    try r.writeAgentRequest("c3", proof: r.ownerProof("other"))  // forged P2, inside the alert's 120 s: held, then dropped as spaced
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=proofBad") }, "audit: \(r.audit)")
    unlink(hold)
    #expect(
      r.wait(40) { r.sup.tickNow(); return r.phonePosts.contains { $0.contains(MainRestartCheck.refusedPhoneLine("owner_stopped")) } },
      "c2's refusal was thrown away: \(r.phonePosts), audit: \(r.audit)")
    settle(r)
    #expect(r.audit.contains("restart_line_dropped kind=proofBad why=spaced"), "audit: \(r.audit)")
    #expect(r.phonePosts.filter { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) }.count == 1, "\(r.phonePosts)")
    #expect(r.phonePosts.filter { $0.contains(MainRestartCheck.refusedPhoneLine("owner_stopped")) }.count == 1, "\(r.phonePosts)")
  }

  /// R4-2: a refusal that carries the phone-clock lead is about the owner's phone and stays true after a later restart: it is not dropped
  /// when a later request is acted on (a routine one is, R3-3).
  @Test func aHeldRefusalThatCarriesTheClockLeadSurvivesALaterRestart() throws {
    let r = try Rig.plainRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      r.teardown()
    }
    r.start()
    #expect(r.runningAfter(starts: 1))
    try r.pinPhone()
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 2))
    #expect(r.wait(5) { r.phonePosts.count == 1 }, "c1's own line runs: \(r.phonePosts)")
    try r.writeAgentRequest("c2", proof: r.ownerProof("c2", frameAgeMs: 6 * 60_000))  // a slow phone clock, too soon after c1
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=refused") }, "audit: \(r.audit)")
    try r.request("c3", owner: true)  // the owner's tap is acted on at once
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 3), "audit: \(r.audit)")
    #expect(!r.audit.contains("why=superseded"), "the clock line was dropped: \(r.audit)")
    unlink(hold)
    #expect(
      r.wait(60) { r.sup.tickNow(); return r.phonePosts.contains { $0.contains("check the phone's clock") } },
      "the clock line never reached the phone: \(r.phonePosts), audit: \(r.audit)")
  }

  /// A forged proof's alert has its own line kind and its own 120 s: a routine refusal line that went a moment before must not make
  /// the alert "spaced" and drop it.
  @Test func aForgedProofAlertGoesEvenWhenARoutineRefusalLineWentSecondsBefore() throws {
    let r = try stoppedRig()
    defer { r.teardown() }
    try r.pinPhone()
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.count == 1 }, "c1's routine refusal line: \(r.phonePosts)")
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains(" post ok=") }, "audit: \(r.audit)")
    r.clock.advance(10)  // inside the 120 s of the refusal kind
    try r.writeAgentRequest("c2", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(
      r.wait(20) { r.sup.tickNow(); return r.phonePosts.contains { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) } },
      "the forged-proof alert never reached the phone: \(r.phonePosts), audit: \(r.audit)")
    // its own 120 s: a second forged proof inside them is still spaced. c2's post must have ended first (then c3 is judged against the
    // mark at once); else c3 is held for it and `settle`'s 30 s clock steps carry the release past the 120 s (the flake of #2106).
    #expect(r.wait(20) { r.sup.tickNow(); return r.audit.components(separatedBy: " post ok=").count - 1 == 2 }, "audit: \(r.audit)")
    r.clock.advance(10)
    try r.writeAgentRequest("c3", proof: r.ownerProof("other"))
    r.sup.tickNow()
    settle(r)
    #expect(r.phonePosts.filter { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) }.count == 1, "\(r.phonePosts)")
  }

  /// The rule as it was and stays (#2106): a held forged-proof line is judged when the post ends. Released more than 120 s after the
  /// last mark, it posts: a slow post does not cost the owner an alert the spacing would have allowed at that moment.
  @Test func aHeldForgedProofAlertReleasedAfterTheGapPosts() throws {
    let r = try stoppedRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      r.teardown()
    }
    try r.pinPhone()
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.writeAgentRequest("c2", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.filter { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) }.count == 1 }, "\(r.phonePosts)")
    r.clock.advance(10)
    try r.writeAgentRequest("c3", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=proofBad") }, "audit: \(r.audit)")
    r.clock.advance(130)  // the slow post ends 140 s after the first mark
    unlink(hold)
    #expect(
      r.wait(40) { r.sup.tickNow(); return r.phonePosts.filter { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) }.count == 2 },
      "the held alert was dropped: \(r.phonePosts), audit: \(r.audit)")
  }

  /// If the first alert's post fails, nothing reached the owner: the second forged proof's alert, held for it, still goes (before,
  /// it was dropped as spaced: no alert at all).
  @Test func aSecondForgedProofAlertGoesWhenTheFirstOnesPostFailed() throws {
    let r = try stoppedRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      unlink(r.postLog + ".fail")
      r.teardown()
    }
    try r.pinPhone()
    FileManager.default.createFile(atPath: hold, contents: Data())
    FileManager.default.createFile(atPath: r.postLog + ".fail", contents: Data())
    try r.writeAgentRequest("c2", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_post kind=proofBad") }, "audit: \(r.audit)")
    r.clock.advance(10)
    try r.writeAgentRequest("c3", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=proofBad") }, "audit: \(r.audit)")
    unlink(r.postLog + ".fail")  // the relay is back for the second one
    unlink(hold)
    #expect(
      r.wait(40) { r.sup.tickNow(); return r.phonePosts.contains { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) } },
      "no alert ever reached the phone: \(r.phonePosts), audit: \(r.audit)")
  }

  /// The common timing of #2106: c2's post fails fast and has ENDED when c3 arrives, still inside the 120 s. Nothing is in flight, so
  /// c3 is judged at once: the failed post's mark must not space it out (the owner has heard nothing yet).
  @Test func aSecondForgedProofAlertGoesWhenTheFirstOnesFailedPostHasAlreadyEnded() throws {
    let r = try stoppedRig()
    let fail = r.postLog + ".fail"
    defer {
      unlink(fail)
      r.teardown()
    }
    try r.pinPhone()
    FileManager.default.createFile(atPath: fail, contents: Data())
    try r.writeAgentRequest("c2", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains(" post ok=0") }, "audit: \(r.audit)")
    r.sup.drain()
    unlink(fail)  // the relay is back
    r.clock.advance(10)
    try r.writeAgentRequest("c3", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(
      r.wait(20) { r.sup.tickNow(); return r.phonePosts.contains { $0.hasSuffix(MainRestartCheck.proofBadPhoneLine) } },
      "no alert reached the phone: \(r.phonePosts), audit: \(r.audit)")
  }

  /// The flood bound under failing posts: forged requests keep coming while every post fails. The newest line held behind the first
  /// failure goes once; every later one is spaced, so no more than two posts (one failed, one retry) go inside the gap. (That a
  /// line held behind the retry's own failure gets no second retry is `PhoneLines`' unit test: a post held by a file cannot be
  /// told from the one before it, so the integration test does not race it.)
  @Test func repeatedPostFailuresLetOnlyOneRetryThroughPerGap() throws {
    let r = try stoppedRig()
    let hold = r.postLog + ".hold"
    let fail = r.postLog + ".fail"
    defer {
      unlink(hold)
      unlink(fail)
      r.teardown()
    }
    try r.pinPhone()
    FileManager.default.createFile(atPath: fail, contents: Data())
    let posts = { r.audit.components(separatedBy: "restart_line_post kind=proofBad").count - 1 }
    let failed = { r.audit.components(separatedBy: " post ok=0").count - 1 }
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.writeAgentRequest("f1", proof: r.ownerProof("other"))
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return posts() == 1 }, "audit: \(r.audit)")
    for id in ["f2", "f3", "f4"] {  // each held behind f1's post, replacing the one before
      try r.writeAgentRequest(id, proof: r.ownerProof("other"))
      r.sup.tickNow()
    }
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_dropped kind=proofBad why=replaced") }, "audit: \(r.audit)")
    unlink(hold)  // f1's post ends, failed; the held line goes once, and fails fast too
    #expect(r.wait(10) { r.sup.tickNow(); return failed() == 2 && posts() == 2 }, "the held line did not go: \(r.audit)")
    for id in ["f5", "f6", "f7"] {  // still failing, still inside the gap: all spaced
      try r.writeAgentRequest(id, proof: r.ownerProof("other"))
      r.sup.tickNow()
      usleep(200_000)
    }
    for _ in 0..<5 {
      r.sup.tickNow()
      usleep(100_000)
    }
    r.sup.drain()
    #expect(posts() == 2, "more than one retry went through the gap: \(posts()) posts, audit: \(r.audit)")
    #expect(r.audit.contains("restart_line_dropped kind=proofBad why=spaced"), "audit: \(r.audit)")
  }

  /// R3-3: a refusal held for a running post is dropped once a later request is acted on: "Main was not restarted" must not land right
  /// after a restart that did happen (the owner's own tap, here).
  @Test func aHeldRefusalIsDroppedWhenALaterRequestIsActedOn() throws {
    let r = try Rig.plainRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      r.teardown()
    }
    r.start()
    #expect(r.runningAfter(starts: 1))
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.request("c1")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 2))
    #expect(r.wait(5) { r.phonePosts.count == 1 }, "c1's own line runs: \(r.phonePosts)")
    try r.request("c2")  // too soon after c1: refused, its line held for c1's post
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audit.contains("restart_line_held kind=refused") }, "audit: \(r.audit)")
    try r.request("c3", owner: true)  // the owner's tap goes at once
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 3), "audit: \(r.audit)")
    #expect(r.audit.contains("restart_line_dropped kind=refused why=superseded"), "audit: \(r.audit)")
    unlink(hold)
    settle(r)
    #expect(!r.phonePosts.contains { $0.contains(MainRestartCheck.refusedPhoneLine("too_soon")) }, "\(r.phonePosts)")
  }

  /// R3-5: a line that is not a refusal and comes due while a post runs is dropped, not queued.
  @Test func aRestartingLineDueWhileAPostRunsIsDroppedNotQueued() throws {
    let r = try Rig.plainRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      r.teardown()
    }
    r.start()
    #expect(r.runningAfter(starts: 1))
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.request("a1")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 2))
    #expect(r.wait(5) { r.phonePosts.filter { $0.contains("Main is restarting") }.count == 1 }, "\(r.phonePosts)")
    r.clock.advance(AgentRecovery.requestMinGap)
    try r.request("a2")
    r.sup.tickNow()
    #expect(r.runningAfter(starts: 3), "audit: \(r.audit)")
    #expect(r.audit.contains("restart_line_dropped kind=restarting why=in_flight"), "audit: \(r.audit)")
    unlink(hold)
    settle(r)
    #expect(r.phonePosts.filter { $0.contains("Main is restarting") }.count == 1, "queued, then sent: \(r.phonePosts)")
    #expect(!r.audit.contains("restart_line_held kind=restarting"), "audit: \(r.audit)")
  }

  /// R3-5 and R3-4: a held refusal still obeys the 120 s spacing when it is retried, and every `restart_line_held` row has an end in the
  /// audit log: replaced by a newer one, or dropped as spaced (or sent, which the other tests show).
  @Test func aHeldRefusalStillObeysTheSpacingAndEveryHeldLineHasAnEnd() throws {
    let r = try stoppedRig()
    let hold = r.postLog + ".hold"
    defer {
      unlink(hold)
      r.teardown()
    }
    FileManager.default.createFile(atPath: hold, contents: Data())
    try r.request("q1")
    r.sup.tickNow()
    #expect(r.wait(5) { r.phonePosts.count == 1 }, "\(r.phonePosts)")
    r.clock.advance(10)
    try r.request("q2")
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audited("restart_line_held") == 1 }, "audit: \(r.audit)")
    r.clock.advance(10)
    try r.request("q3")
    r.sup.tickNow()
    #expect(r.wait(5) { r.sup.tickNow(); return r.audited("restart_line_held") == 2 }, "audit: \(r.audit)")
    #expect(r.audited("restart_line_dropped kind=refused why=replaced") == 1, "q2 was replaced by q3: \(r.audit)")
    unlink(hold)  // 20 s after q1's line: too soon for another refusal line
    #expect(r.wait(20) { r.sup.tickNow(); return r.audited("restart_line_dropped kind=refused why=spaced") == 1 }, "audit: \(r.audit)")
    settle(r)
    #expect(r.phonePosts.count == 1, "the held line went inside the spacing: \(r.phonePosts)")
    #expect(r.audited("restart_line_held") == 2 && r.audited("restart_line_dropped kind=refused why=spaced") == 1)
  }
}

private final class Flag: @unchecked Sendable {
  private let lock = NSLock()
  private var v = false
  var isSet: Bool { lock.withLock { v } }
  func set() { lock.withLock { v = true } }
}

private final class Counter: @unchecked Sendable {
  private let lock = NSLock()
  private var n = 0
  var value: Int { lock.withLock { n } }
  func add() { lock.withLock { n += 1 } }
}
