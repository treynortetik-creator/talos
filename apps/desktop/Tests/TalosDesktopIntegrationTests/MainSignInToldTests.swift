import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Main at Claude's sign-in screen and the phone: one fixed-words line per spell (`Supervisor.mainSignInWatch`). The screen on the pane is
/// driven by the test (`main-sign-in-spell.sh` reads `$FAKE_STATE_DIR/screen`), and the "awake" clock moves only when the test says, so a
/// two-minute wait is a jump of a few seconds. Nothing is ever typed into the sign-in screen.
@Suite("Main sign-in told to the phone", .serialized, .enabled(if: Rig.hasTmux))
struct MainSignInToldTests {
  static let wait = 5.0
  static func timings(wait: Double = MainSignInToldTests.wait, promptSettle: Double? = nil) -> Supervisor.Timings {
    var t = Rig.defaultTimings()
    if let promptSettle { t.promptSettle = promptSettle }
    t.signInTellWait = wait
    t.signInRetry = 5
    return t
  }

  final class Spell {
    let r: Rig
    let keys = KeyLog()
    init(start: String = "login-method", wait: Double = MainSignInToldTests.wait, post: String? = nil, promptSettle: Double? = nil) throws {
      r = try Rig(
        .tmux, scenario: "main-sign-in-spell.sh", env: ["FAKE_DLG_KEYLOG": keys.path, "FAKE_FS_START": start],
        timings: MainSignInToldTests.timings(wait: wait, promptSettle: promptSettle))
    }
    deinit { keys.remove() }
    var told: [String] { r.phonePosts.filter { $0.contains(SupervisorNotice.mainSignedOutLine) } }
    /// The phone has `n` lines and the app has finished noting each one (its record is written after the post ends: a test that moves on at
    /// the phone's line alone can beat it).
    func told(_ n: Int) -> Bool { told.count == n && r.audit.components(separatedBy: " main_signed_out_told ").count - 1 == n }
    var failedLog: String { r.postLog + ".failed" }
    var failedPosts: Int { ((try? String(contentsOfFile: failedLog, encoding: .utf8)) ?? "").split(separator: "\n").count }
    var recordPath: String { r.talosHome + "/main-sign-in-told" }
    /// The pane itself (a read of the host's rows) shows Claude's input box with no sign-in on it.
    var paneIsReady: Bool {
      guard let rows = r.host.visibleRows() else { return false }
      return Supervisor.claudeIsReady(rows: rows, live: DialogMatcher.liveDialog(rows), warningLive: DialogMatcher.liveDevChannels(rows))
    }
    func show(_ screen: String) { try? screen.write(toFile: r.stateDir + "/screen", atomically: true, encoding: .utf8) }
    /// How many spells the app has first seen on the pane (`main_sign_in_seen`: where the spell's wait starts).
    var seenCount: Int { r.audit.components(separatedBy: " main_sign_in_seen ").count - 1 }
    /// The app has looked at the pane and started the spell's wait (`seen` spells so far), then the wait is over. The awake clock moves only
    /// by the test's jump, so a jump that lands before the app's first look would start the wait after it and nothing would ever move it on:
    /// a fixed pause is not enough on a loaded machine, where that first look can come seconds after the screen is drawn.
    func lookThenWaitOut(seen: Int = 1) {
      #expect(r.wait(25) { seenCount >= seen }, "the app never saw the sign-in: \(r.audit)")
      r.clock.advance(MainSignInToldTests.wait + 1)
    }
    /// Waits for `cond` (the line told). A look that could not be read can start the spell's wait again, and the one jump of the awake clock is
    /// then spent: so the clock is jumped again each time the app starts a wait afresh.
    func waitTold(_ cond: () -> Bool) -> Bool {
      var seen = seenCount
      return r.wait(25) {
        let now = seenCount
        if now > seen {
          seen = now
          r.clock.advance(MainSignInToldTests.wait + 1)
        }
        return cond()
      }
    }
  }

  /// The owner at the sign-in screen of a running Main (a `/login` typed into it) is the owner in the middle of something: an auto-update
  /// must not restart Main under them. The prompt watch says nothing for this screen, so the quiet check reads the pane itself
  /// (`signInIsLive`). This pins the outcome; the sign-in needs-you card can hold the update too, so it does not isolate that one guard.
  @Test func aSignInScreenOnARunningMainKeepsAnAutoUpdateFromRestartingIt() throws {
    let s = try Spell(start: "ready")
    defer { s.r.teardown() }
    s.r.start()
    func isRunning() -> Bool {
      !s.r.sup.autoUpdateLook().notQuiet.contains { if case .mainPhase = $0 { return true } else { return false } }
    }
    #expect(s.r.wait(25) { s.paneIsReady && isRunning() }, "Main never ran: \(s.r.sup.autoUpdateLook().notQuiet)")
    #expect(!s.r.sup.autoUpdateLook().notQuiet.contains(.mainNeedsOwner), "needs the owner before any sign-in screen")
    s.show("login-method")
    #expect(s.r.wait(25) { s.r.sup.autoUpdateLook().notQuiet.contains(.mainNeedsOwner) }, "\(s.r.sup.autoUpdateLook().notQuiet)")
  }

  @Test func theSignInScreenIsToldOnceAfterTheWaitAndNothingIsTyped() throws {
    let s = try Spell()
    defer { s.r.teardown() }
    s.r.start()
    #expect(s.r.wait(25) { s.seenCount >= 1 }, "the app never saw the sign-in: \(s.r.audit)")
    #expect(s.told.isEmpty, "told before the wait was over: \(s.r.posts)")
    s.r.clock.advance(Self.wait + 1)
    #expect(s.waitTold { s.told.count == 1 }, "posts: \(s.r.posts) audit: \(s.r.audit)")
    Thread.sleep(forTimeInterval: 1.5)
    s.r.clock.advance(Self.wait + 1)
    Thread.sleep(forTimeInterval: 2)
    #expect(s.told.count == 1, "told again in the same spell: \(s.r.posts)")
    #expect(s.keys.keys.isEmpty, "nothing typed into the sign-in screen: \(s.keys.keys)")
    #expect(FileManager.default.fileExists(atPath: s.recordPath), "the spell is on record")
  }

  /// The first look at the pane can come late (a loaded machine): the wait must still run its course, so the jump of the awake clock
  /// has to follow the look, never a fixed pause. Here the screen is only drawn well after the old pause would have ended.
  @Test func aFirstLookThatComesLateIsStillFollowedByTheWaitAndTheTell() throws {
    let s = try Spell(start: "blank")
    defer { s.r.teardown() }
    s.r.start()
    let late = Thread { Thread.sleep(forTimeInterval: 2.5); s.show("login-method") }
    late.start()
    s.lookThenWaitOut()
    #expect(s.waitTold { s.told(1) }, "a late first look was never followed by the tell: \(s.r.posts) audit: \(s.r.audit)")
  }

  @Test func anOwnerWhoSignsInDuringTheWaitIsNotPinged() throws {
    let s = try Spell()
    defer { s.r.teardown() }
    s.r.start()
    #expect(s.r.wait(25) { s.seenCount >= 1 }, "the app never saw the sign-in: \(s.r.audit)")
    s.show("ready")
    #expect(s.r.wait(25) { s.paneIsReady }, "the pane never showed Main signed in")
    s.r.clock.advance(Self.wait + 1)  // the wait is over, with Main signed in on the pane
    Thread.sleep(forTimeInterval: 2)
    #expect(s.told.isEmpty, "pinged although Main was signed in before the wait ended: \(s.r.posts)")
    #expect(!FileManager.default.fileExists(atPath: s.recordPath))
    s.show("login-method")  // signed out again: a new wait, which the jump already made does not shorten
    #expect(s.r.wait(25) { s.seenCount >= 2 }, "the spell did not start afresh: \(s.r.audit)")
    Thread.sleep(forTimeInterval: 1.5)
    #expect(s.told.isEmpty, "told with no wait: the earlier jump was counted into the new spell: \(s.r.posts)")
    s.r.clock.advance(Self.wait + 1)
    #expect(s.waitTold { s.told(1) }, "the new spell was never told: \(s.r.posts) audit: \(s.r.audit)")
  }

  /// A fresh look at the pane just before the post that cannot be read says nothing about the screen: the wait that has run stands, and the
  /// line goes at the next look, with no second jump of the clock.
  @Test func aFreshLookThatCouldNotBeReadDoesNotStartTheWaitAgain() throws {
    let s = try Spell()
    defer { s.r.teardown() }
    let reads = ReadFaultHost.Box()
    s.r.sup.detach()
    s.r.wrapHost = { ReadFaultHost($0, reads) }
    s.r.makeSupervisor()
    s.r.start()
    #expect(s.r.wait(25) { s.seenCount >= 1 }, "the app never saw the sign-in: \(s.r.audit)")
    reads.failNextFreshRead()
    s.r.clock.advance(Self.wait + 1)  // one jump only
    #expect(s.r.wait(25) { reads.failed >= 1 }, "no fresh look was made: \(s.r.audit)")
    #expect(s.r.wait(25) { s.told(1) }, "the wait began again after a look that could not be read: \(s.r.posts) audit: \(s.r.audit)")
    #expect(s.seenCount == 1, "the wait was started again: \(s.r.audit)")
  }

  @Test func aFailedPostIsTriedAgainUntilItHasGoneOut() throws {
    let s = try Spell()
    defer { s.r.teardown() }
    FileManager.default.createFile(atPath: s.r.postLog + ".fail", contents: Data())  // the relay is down
    s.r.start()
    s.lookThenWaitOut()
    #expect(s.r.wait(25) { s.failedPosts >= 1 && s.r.audit.contains("main_signed_out_post_failed") }, "no attempt: \(s.r.audit)")
    #expect(s.told.isEmpty)
    #expect(!FileManager.default.fileExists(atPath: s.recordPath), "marked as told although the post failed")
    try FileManager.default.removeItem(atPath: s.r.postLog + ".fail")  // back up
    s.r.clock.advance(Self.wait + 1)
    #expect(s.waitTold { s.told.count == 1 }, "never sent after the relay came back: \(s.r.audit)")
    s.r.clock.advance(Self.wait + 1)
    Thread.sleep(forTimeInterval: 2)
    #expect(s.told.count == 1, "sent again after it had gone out: \(s.r.posts)")
  }

  @Test func theSpellSurvivesAnAppRelaunchAndIsNotEndedByABlankBootOrThemeScreen() throws {
    let s = try Spell()
    defer { s.r.teardown() }
    s.r.start()
    s.lookThenWaitOut()
    #expect(s.waitTold { s.told(1) }, "posts: \(s.r.posts) audit: \(s.r.audit)")
    for screen in ["blank", "boot", "theme", "blank", "login-method"] {
      s.show(screen)
      Thread.sleep(forTimeInterval: 1.2)
      s.r.clock.advance(Self.wait + 1)
    }
    Thread.sleep(forTimeInterval: 1.5)
    #expect(s.told.count == 1, "a screen that is not the sign-in ended the spell: \(s.r.posts)")
    s.r.sup.detach()  // the app quits and comes back in the same spell
    let reads = ReadFaultHost.Box()
    s.r.wrapHost = { ReadFaultHost($0, reads) }
    let again = s.r.makeSupervisor()
    again.startTicking()
    again.attachOrStart(allowColdStart: false)
    #expect(s.r.wait(25) { reads.served >= 2 }, "the relaunched app never looked at the pane: \(s.r.audit)")
    s.r.clock.advance(Self.wait + 1)
    let after = reads.served
    #expect(s.r.wait(25) { reads.served >= after + 3 }, "the relaunched app stopped looking after the wait: \(s.r.audit)")
    #expect(s.told.count == 1, "told again after an app relaunch: \(s.r.posts)")
    #expect(s.r.audit.contains(" attach "), "the relaunched app attached to the pane: \(s.r.audit)")
  }

  @Test func onlyMainReallySignedInEndsTheSpellAndTheNextOneIsToldAgain() throws {
    let s = try Spell()
    defer { s.r.teardown() }
    s.r.start()
    s.lookThenWaitOut()
    #expect(s.waitTold { s.told(1) }, "posts: \(s.r.posts)")
    s.show("ready")
    #expect(s.r.wait(15) { !FileManager.default.fileExists(atPath: s.recordPath) }, "a signed-in Main left the spell on record: \(s.r.audit)")
    s.show("login-method")  // `/login` typed into a running Main
    s.lookThenWaitOut(seen: 2)
    #expect(s.waitTold { s.told(2) }, "the next spell was not told: \(s.r.posts) audit: \(s.r.audit)")
  }

  @Test func aMainAlreadyAtTheSignInScreenWhenTheAppAttachesIsTold() throws {
    let s = try Spell(wait: 1_000_000)  // the first copy of the app never gets to tell
    defer { s.r.teardown() }
    s.r.start()
    #expect(s.r.wait(25) { s.seenCount >= 1 }, "the first copy never saw the sign-in: \(s.r.audit)")
    s.r.sup.detach()
    s.r.timings = Self.timings()
    let attached = s.r.makeSupervisor()
    attached.startTicking()
    attached.attachOrStart(allowColdStart: false)
    #expect(s.r.wait(25) { s.seenCount >= 2 }, "the second copy never saw the sign-in: \(s.r.audit)")  // the first copy saw it once
    s.r.clock.advance(Self.wait + 1)
    #expect(s.waitTold { s.told.count == 1 }, "an attach to a pane already at the sign-in was not told: \(s.r.posts) audit: \(s.r.audit)")
    #expect(s.r.audit.contains(" attach "), "the second copy attached: \(s.r.audit)")
  }

  /// With no `talos-app` post to be made (a damaged config.json names no thread), the line still reaches the owner as the Mac's own signed
  /// system row, and the spell counts as told: no retry every minute for ever.
  @Test func withNoPhonePostPossibleTheLineGoesAsTheMacsOwnRowAndIsToldOnce() throws {
    let s = try Spell()
    defer { s.r.teardown() }
    try "{\"agent\": garbage".write(toFile: s.r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    let o = try #require((try JSONSerialization.jsonObject(with: Data(contentsOf: SystemPostFixture.url))) as? [String: Any])
    try JSONSerialization.data(withJSONObject: try #require(o["key_file"])).write(to: URL(fileURLWithPath: s.r.talosHome + "/bridge.key"))
    try "TALOS_APP_RELAY_URL=https://relay.example.com\n".write(toFile: s.r.talosHome + "/bridge.env", atomically: true, encoding: .utf8)
    s.r.start()
    s.lookThenWaitOut()
    let rows = {
      s.r.agentsProbe.sent.compactMap { $0.httpBody.flatMap { String(data: $0, encoding: .utf8) } }.filter { $0.contains("waiting at its sign-in screen") }
    }
    #expect(s.waitTold { rows().count == 1 && s.r.audit.contains(" main_signed_out_told ") }, "rows: \(rows()) audit: \(s.r.audit)")
    s.r.clock.advance(Self.wait + 1)
    Thread.sleep(forTimeInterval: 2)
    s.r.clock.advance(Self.wait + 1)
    Thread.sleep(forTimeInterval: 2)
    #expect(rows().count == 1, "the row was sent again: \(rows())")
    #expect(!s.r.audit.contains("main_signed_out_post_failed"), "audit: \(s.r.audit)")
  }
}

/// Counts the pane reads the app makes and can fail one: the read that follows another within a moment (the fresh look just before a post
/// comes straight after the tick's own read, while ticks are 0.2 s apart). Everything else goes to the real host.
final class ReadFaultHost: PtyHost, @unchecked Sendable {
  final class Box: @unchecked Sendable {
    private let lock = NSLock()
    private var armed = false
    private var lastServed = Date.distantPast
    private var nServed = 0
    private var nFailed = 0
    var served: Int { lock.withLock { nServed } }
    var failed: Int { lock.withLock { nFailed } }
    func failNextFreshRead() { lock.withLock { armed = true } }
    func shouldFail() -> Bool {
      lock.withLock {
        if armed, Date().timeIntervalSince(lastServed) < 0.1 {
          armed = false
          nFailed += 1
          return true
        }
        return false
      }
    }
    func didServe() { lock.withLock { nServed += 1; lastServed = Date() } }
  }
  private let base: PtyHost
  private let box: Box
  init(_ base: PtyHost, _ box: Box) {
    self.base = base
    self.box = box
  }
  var kind: HostKind { base.kind }
  func start(executable: String, args: [String], env: [String: String], cwd: String) throws { try base.start(executable: executable, args: args, env: env, cwd: cwd) }
  func restart(executable: String, args: [String], env: [String: String], cwd: String) throws { try base.restart(executable: executable, args: args, env: env, cwd: cwd) }
  func attachIfRunning() -> Bool { base.attachIfRunning() }
  func send(keys: [UInt8]) -> SendOutcome { base.send(keys: keys) }
  func sendDialogKey(_ key: DialogKey) -> SendOutcome { base.sendDialogKey(key) }
  func sendSelectNumber(_ n: SelectNumber) -> SendOutcome { base.sendSelectNumber(n) }
  func sendAnswerText(_ t: AnswerText) -> SendOutcome { base.sendAnswerText(t) }
  func sendEscape() -> SendOutcome { base.sendEscape() }
  func visibleRows() -> [String]? {
    if box.shouldFail() { return nil }
    let rows = base.visibleRows()
    box.didServe()
    return rows
  }
  func lastOutputAt() -> Date? { base.lastOutputAt() }
  func terminate(graceSeconds: Double) { base.terminate(graceSeconds: graceSeconds) }
  func close() { base.close() }
  func detach() { base.detach() }
  func clientActivity() -> Double? { base.clientActivity() }
  func clientActivities() -> [Double]? { base.clientActivities() }
  var childPid: Int32? { base.childPid }
  var onExit: (@Sendable (ExitInfo) -> Void)? {
    get { base.onExit }
    set { base.onExit = newValue }
  }
  func setMarker(_ key: String, _ value: String) { base.setMarker(key, value) }
  func marker(_ key: String) -> String? { base.marker(key) }
}
