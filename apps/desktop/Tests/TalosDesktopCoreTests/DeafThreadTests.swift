import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The deaf-thread alarm's pure parts (`DeafWatch`, the words, the two files), against real and synthetic screens.
@Suite("The deaf-thread alarm")
struct DeafThreadTests {
  /// The screen that kept a thread deaf for hours: a menu under the empty box. The same guard that refuses the key says so, with no key.
  @Test func theScreenThatKeptThreadsDeafIsDeaf() throws {
    let rows = try RealScreens.rows("unknown-menu-under-box", in: "synthetic")
    #expect(DeafWatch.look(rows) == .deaf("row_under_box"))
  }

  /// A real owner draft: a box at column 0 holding the owner's own text, with a row under it that Claude Code never draws. The draft hold
  /// speaks for it (its own line); the screen is not called deaf. The same screen with an empty box is deaf.
  @Test func aBoxHoldingTheOwnersDraftIsTheDraftHoldsToSay() throws {
    var rows = try RealScreens.rows("unknown-menu-under-box", in: "synthetic")
    let at = try #require(rows.lastIndex { $0.hasPrefix("\u{276F}") })
    #expect(DeafWatch.look(rows, escaped: rows) == .deaf("row_under_box"), "control: an empty box is deaf")
    rows[at] = "\u{276F}\u{00A0}remind me to call the plumber"
    #expect(DeafWatch.look(rows, escaped: rows) == .none, "the owner's text is in the box")
    #expect(DeafWatch.look(rows) == .deaf("row_under_box"), "without the colours it cannot be told: the plain read stays deaf")
  }

  private func waiting(at: Double, _ threads: String, v: Int = 1) -> Data {
    Data("{\"v\":\(v),\"at\":\(Int(at * 1000)),\"threads\":\(threads)}".utf8)
  }

  @Test func onlyAnOwnerMessageThatHasWaitedUnreadIsStuck() {
    let read = { (threads: String, now: Double) in
      OwnerWaiting.parse(waiting(at: now, threads), thread: "trip", now: now).stuck(now: now, wait: 60)
    }
    #expect(!read("{}", 5000), "nothing waits, or it has been read")
    #expect(!read("{\"other\":1000000}", 5000), "another thread's message")
    #expect(!read("{\"trip\":1000000}", 1059))
    #expect(read("{\"trip\":1000000}", 1060))
    #expect(read("{\"trip\":1000000}", 100), "the clock was set back: told, never kept quiet")
  }
}
