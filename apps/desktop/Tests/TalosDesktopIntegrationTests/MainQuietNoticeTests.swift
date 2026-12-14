import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Issue 1439 on MAIN's pane (0.1.24): Claude Code's harmless one-time notices stop Main the way they stopped a thread, so Main gets the same
/// answer: the row that changes nothing, once per screen, through the checked pane key path. Real private tmux server; `pane-select.sh` draws the
/// SYNTHETIC screens (../synthetic) and logs every key. Never Yes or Apply; anything that is not exactly the notice is a card and no key.
@Suite("Quiet notices on Main's pane", .serialized, .enabled(if: Rig.hasTmux))
struct MainQuietNoticeTests {
  private func make(_ pane: String, sticky: Bool = false) throws -> (Rig, KeyLog) {
    let keys = KeyLog()
    var t = Rig.defaultTimings()
    t.promptSettle = 0.6
    var env = ["FAKE_DLG_KEYLOG": keys.path, "FAKE_PANE": pane]
    if sticky { env["FAKE_PANE_STICKY"] = "1" }
    return (try Rig(.tmux, scenario: "pane-select.sh", env: env, timings: t), keys)
  }

  private func why(_ r: Rig, _ keys: KeyLog) -> Comment { Comment(rawValue: "keys \(keys.keys); audit: \(r.audit)") }

  @Test(arguments: [("renderer", "DIGIT:2"), ("renderer346", "DIGIT:2"), ("compact", "DIGIT:2")])
  func theNoChangeRowIsPressedOnceAndNeverTheOtherOne(pane: String, key: String) throws {
    let (r, keys) = try make(pane)
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { keys.keys.contains(key) }, why(r, keys))
    // timing-ok: a negative window of several ticks
    usleep(2_000_000)
    #expect(keys.keys.filter { $0.hasPrefix("DIGIT") } == [key], why(r, keys))
    #expect(r.sup.status.paneDialog == nil, why(r, keys))
  }

  /// A compact question with two rows that could be the no-change one is a card and nothing is pressed.
  @Test func aCompactQuestionItCannotAnswerSafelyIsACardAndNothingIsPressed() throws {
    let (r, keys) = try make("compact-two")
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { r.sup.status.paneDialog != nil }, why(r, keys))
    // timing-ok: a negative window of several ticks
    usleep(2_000_000)
    #expect(keys.keys.isEmpty, why(r, keys))
    #expect(r.sup.status.paneDialog?.options == ["Apply", "Keep 1M", "Keep 400k"])
  }

  /// A screen that stays after the one press is pressed no second time; it is a card instead.
  @Test func aScreenThatStaysIsPressedOnceThenAnOfferedCard() throws {
    let (r, keys) = try make("renderer", sticky: true)
    defer { r.teardown(); keys.remove() }
    r.start()
    #expect(r.wait(25) { keys.keys.contains("DIGIT:2") }, why(r, keys))
    // the rig's awake clock only moves when a test moves it, and the answer's wait for the screen to go starts its deadline only once the key has
    // been sent (after it shows in the log). One jump can come before that deadline is set and then never reach it, so the clock moves on every
    // look until the answer is audited: the wait runs out whatever the load, then the memory of a key that may have landed (the unchanged screen
    // is offered again after it)
    #expect(r.wait(25) { r.clock.advance(3); return r.audit.contains("main_notice_answered") }, why(r, keys))
    r.clock.advance(1000)
    #expect(r.wait(25) { r.sup.status.paneDialog != nil }, why(r, keys))
    // timing-ok: a negative window of several ticks
    usleep(2_000_000)
    #expect(keys.keys.filter { $0.hasPrefix("DIGIT") } == ["DIGIT:2"], why(r, keys))
    #expect(r.sup.status.paneDialog?.options == ["Yes, try it", "Not now"])
  }
}
