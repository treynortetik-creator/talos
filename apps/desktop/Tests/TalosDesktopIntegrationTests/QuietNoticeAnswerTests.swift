import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Issue 1439 in a real private tmux server: a thread's pane stops on one of Claude Code's one-time notices, and Talos presses the row that changes
/// nothing, by itself, once. `pane-select.sh` draws the SYNTHETIC screen (../synthetic) and logs every key. That a digit picks a row at once is
/// assumed, as for every Select.
@Suite("Quiet notices on a thread's pane", .serialized, .enabled(if: Rig.hasTmux))
struct QuietNoticeAnswerTests {
  private func make(_ pane: String, sticky: Bool = false) throws -> (WorkerRig, KeyLog) {
    let keys = KeyLog()
    var env = ["FAKE_PANE": pane, "FAKE_DLG_KEYLOG": keys.path]
    if sticky { env["FAKE_PANE_STICKY"] = "1" }
    let r = try WorkerRig(scenario: "pane-select.sh", extraEnv: env)
    r.trackNotices(NoticeLog())
    return (r, keys)
  }

  @Test(arguments: [("renderer", "DIGIT:2"), ("compact", "DIGIT:2")])
  func theNoChangeRowIsPressedOnceAndNeverTheOtherOne(pane: String, key: String) throws {
    let (r, keys) = try make(pane)
    defer { r.teardown(); keys.remove() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { keys.keys.contains(key) }, "\(keys.keys) \(r.why("trip"))")
    // timing-ok: a negative window of several ticks
    usleep(2_000_000)
    #expect(keys.keys.filter { $0.hasPrefix("DIGIT") } == [key], "\(keys.keys)")
    #expect(r.offer == nil, "answered, so no card is left standing: \(String(describing: r.offer))")
  }

  /// A compact question Talos cannot answer safely (two rows that could be the no-change one) is a card, and nothing is pressed.
  @Test func aCompactQuestionItCannotAnswerSafelyIsACardAndNothingIsPressed() throws {
    let (r, keys) = try make("compact-two")
    defer { r.teardown(); keys.remove() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { r.offer != nil }, "no card: \(keys.keys) \(r.why("trip")) \(r.mgr.needsYou())")
    // timing-ok: a negative window of several ticks
    usleep(2_000_000)
    #expect(keys.keys.isEmpty, "\(keys.keys)")
    #expect(r.offer?.options == ["Apply", "Keep 1M", "Keep 400k"])
  }

  @Test func aScreenThatStaysIsPressedOnceThenOfferedAsACard() throws {
    let (r, keys) = try make("renderer", sticky: true)
    defer { r.teardown(); keys.remove() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(20) { r.offer != nil }, "no card: \(keys.keys) \(r.why("trip"))")
    // timing-ok: a negative window of several ticks
    usleep(2_000_000)
    #expect(keys.keys.filter { $0.hasPrefix("DIGIT") } == ["DIGIT:2"], "\(keys.keys)")
    #expect(r.offer?.options == ["Yes, try it", "Not now"])
  }
}
