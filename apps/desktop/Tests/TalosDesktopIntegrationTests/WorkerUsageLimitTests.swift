import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

@Suite("Usage-limit screen on a thread session", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUsageLimitTests {
  @Test func usageLimitShowsResetAndNeverTakesAnUnofferedAnswer() throws {
    let keys = KeyLog()
    let trigger = TestTemp.base + "ul-\(UUID().uuidString.prefix(8))"
    let end = TestTemp.base + "ul-end-\(UUID().uuidString.prefix(8))"
    let r = try WorkerRig(
      scenario: "dialog-real.sh", extraEnv: ["FAKE_DLG": "ul", "FAKE_DLG_KEYLOG": keys.path, "FAKE_DLG_LATE": trigger, "FAKE_DLG_UL_END": end])
    defer { r.teardown(); keys.remove(); unlink(trigger); unlink(end) }
    r.trackNotices(NoticeLog())
    r.mgr.startTicking()
    try r.wake("trip", action: "resume", ids: [])
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    // keys the pane got while the screen was up (before it, and after it went, the fake logs them as PRE:)
    let onScreen = { keys.keys.filter { !$0.hasPrefix("PRE:") } }
    let kind = { (r.rawEntry()?["needs_you"] as? [String: Any])?["kind"] as? String }
    let resetsAt = { (r.rawEntry()?["needs_you"] as? [String: Any])?["resets_at"] as? String }

    let shownAt = Date()
    FileManager.default.createFile(atPath: trigger, contents: Data())
    #expect(r.wait(15) { kind() == "usage limit" }, "\(String(describing: r.rawEntry()))")
    // the reset as an instant, beside the kind: the next 4pm in the zone the screen names
    expectParisFourPm(resetsAt(), readAfter: shownAt, readBy: Date())
    // a message for the thread: its pointer is owed, and is never typed onto this screen
    try r.wake("trip")
    // the card's two buttons are offered (row 7); a click for a dialog id that is not the offer's, or on a row that spends credits, presses nothing
    #expect(r.wait(10) { r.mgr.popupOffers().first?.dialog.options == ["Stop and wait", "Switch model"] }, "\(r.mgr.popupOffers())")
    let clicked = Locked<PopupAnswerResult?>(nil)
    r.mgr.popupAnswer(thread: "trip", dialogId: "d_forged", action: .choose(2, label: "Switch to usage credits")) { clicked.set($0) }
    #expect(r.wait(5) { clicked.get() != nil })
    #expect(clicked.get() == .nothing(.notOffered))
    r.ticksPass()
    Thread.sleep(forTimeInterval: 0.3)  // timing-ok: allow the fake to log stray keys
    #expect(onScreen().isEmpty, "no Enter, no digit, no arrow, no Escape, no pointer text: \(keys.keys)")
    #expect(r.typedLines.isEmpty)
    #expect(kind() == "usage limit", "still waiting on the owner")

    // the owner pressed Esc at the Mac: the screen goes, and with it needs-you
    FileManager.default.createFile(atPath: end, contents: Data())
    #expect(r.wait(15) { kind() == nil && r.mgr.needsYou()["trip"] == nil }, "\(String(describing: r.rawEntry()))")
  }
}

/// A value set on one thread and read on another.
final class Locked<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T
  init(_ v: T) { value = v }
  func set(_ v: T) { lock.withLock { value = v } }
  func get() -> T { lock.withLock { value } }
}
