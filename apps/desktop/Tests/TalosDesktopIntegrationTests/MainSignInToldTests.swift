import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Main at Claude's sign-in screen and the phone: one fixed-words line per spell (`Supervisor.mainSignInWatch`). The screen on the pane is
/// driven by the test (`main-sign-in-spell.sh` reads `$FAKE_STATE_DIR/screen`), and the "awake" clock moves only when the test says, so a
/// two-minute wait is a jump of a few seconds. Nothing is ever typed into the sign-in screen.
@Suite("Main sign-in told to the phone", .enabled(if: Rig.hasTmux))
struct MainSignInToldTests {
  static let wait = 5.0
  static func timings() -> Supervisor.Timings {
    var t = Rig.defaultTimings()
    t.signInTellWait = Self.wait
    t.signInRetry = 5
    return t
  }

  final class Spell {
    let r: Rig
    let keys = KeyLog()
    init(start: String = "login-method") throws {
      r = try Rig(
        .tmux, scenario: "main-sign-in-spell.sh", env: ["FAKE_DLG_KEYLOG": keys.path, "FAKE_FS_START": start],
        timings: MainSignInToldTests.timings())
    }
    deinit { keys.remove() }
    var told: [String] { r.phonePosts.filter { $0.contains(SupervisorNotice.mainSignedOutLine) } }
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
    #expect(s.r.wait(5) { FileManager.default.fileExists(atPath: s.recordPath) })
    s.r.clock.advance(Self.wait + 1)
    s.r.sup.tickNow()
    #expect(!s.r.wait(1) { s.told.count > 1 }, "sent again after it had gone out: \(s.r.posts)")
  }
}
