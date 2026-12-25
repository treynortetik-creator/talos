import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The deaf-thread alarm's pure parts (`DeafWatch`, the words, the two files), against real and synthetic screens.
@Suite("The deaf-thread alarm")
struct DeafThreadTests {
  // MARK: which screens count

  /// The screen that kept a thread deaf for hours: a menu under the empty box. The same guard that refuses the key says so, with no key.
  @Test func theScreenThatKeptThreadsDeafIsDeaf() throws {
    let rows = try RealScreens.rows("unknown-menu-under-box", in: "synthetic")
    #expect(DeafWatch.screenIsDeaf(rows))
  }

  /// Claude's own idle screen, and one holding the owner's draft, are not deaf (a draft has its own held state; the box is fine).
  @Test func anIdleScreenAndADraftAreNotDeaf() throws {
    #expect(!DeafWatch.screenIsDeaf(try RealScreens.rows("empty-input", in: "real-2.1.318")))
    #expect(!DeafWatch.screenIsDeaf(try RealScreens.rows("draft-input", in: "real-2.1.318")))
  }

  /// #1827 (a recheck of #1586): a working thread whose status row carries Claude Code's own update notice is never told as deaf, in any form the
  /// repo has a capture or vector for: the real pane (Restart to update), the older words (Restart to apply), and the notice cut at the pane's
  /// edge (Restart t…). An hour of looks, five seconds apart, raises nothing. Not sourced (no capture in the repo, so not tested): Claude Code's
  /// failed-update row, an update-available row and a version row.
  @Test func aWorkingThreadWithTheUpdateNoticeOnItsStatusRowIsNeverFlaggedDeaf() throws {
    let real = try KeyGuardTests.capture("real-1586-agents-tray/bottom.txt")
    #expect(real.contains { $0.contains("Update installed · Restart to update") }, "control: the notice is on the pane")
    let words = ["Restart to update", "Restart to apply", "Restart t…"]
    for restart in words {
      let rows = real.map { $0.replacingOccurrences(of: "Restart to update", with: restart) }
      #expect(rows.contains { $0.contains(restart) }, "control: \(restart)")
      #expect(DeafWatch.look(rows) == .clear, "\(restart)")
      var w = DeafWatch()
      var raised: [DeafWatch.Step] = []
      for i in 0..<720 {
        let deaf: Bool
        if case .deaf = DeafWatch.look(rows) { deaf = true } else { deaf = false }
        raised += w.observe(deaf: deaf, awake: Double(i) * 5, wall: 1_000_000 + Double(i) * 5)
      }
      #expect(raised.isEmpty, "\(restart): \(raised)")
    }
    // the guard still refuses something else on that row: the check was not loosened
    let strange = real.map { $0.replacingOccurrences(of: "Restart to update", with: "Restart to update · Approve? y/n") }
    if case .deaf = DeafWatch.look(strange) {} else { Issue.record("a row with a word the guard does not know must still read deaf") }
  }

  // MARK: a session at work

  /// A thread with helpers and a long command was called stuck in the middle of its turn, again and again (12-24). While its files move it is
  /// at work, and a command may run ten minutes without a line; a pane that only draws, with nothing written for longer, is not (#1588).
  @Test func aSessionWhoseFilesMoveIsAtWorkWhateverItsScreenShows() {
    #expect(DeafWatch.atWork(silentFor: 5, busy: false))
    #expect(DeafWatch.atWork(silentFor: 610, busy: true))
    #expect(!DeafWatch.atWork(silentFor: 610, busy: false))
    #expect(!DeafWatch.atWork(silentFor: 1000, busy: true))
    #expect(!DeafWatch.atWork(silentFor: nil, busy: true))
  }

  /// A real owner draft: a box at column 0 holding the owner's own text, with a row under it that Claude Code never draws. The draft hold
  /// speaks for it (its own line); the screen is not called deaf. The same screen with an empty box is deaf.
  @Test func aBoxHoldingTheOwnersDraftIsTheDraftHoldsToSay() throws {
    var rows = try RealScreens.rows("unknown-menu-under-box", in: "synthetic")
    let at = try #require(rows.lastIndex { $0.hasPrefix("\u{276F}") })
    #expect(DeafWatch.why(rows, escaped: rows) == "row_under_box", "control: an empty box is deaf")
    rows[at] = "\u{276F}\u{00A0}remind me to call the plumber"
    #expect(DeafWatch.why(rows, escaped: rows) == nil, "the owner's text is in the box")
    #expect(DeafWatch.why(rows) == "row_under_box", "without the colours it cannot be told: the plain read stays deaf")
  }

  // MARK: an owner message that is stuck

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

  // MARK: the clock

  @Test func theNoticeComesOnceAtTheWaitAndNeedsYouOnceAtTheLongWait() {
    var w = DeafWatch(noticeAfter: 60, needsYouAfter: 600)
    var all: [DeafWatch.Step] = []
    for s in stride(from: 0.0, through: 900, by: 1) { all += w.observe(deaf: true, awake: s, wall: 1000 + s) }
    #expect(all == [.notice, .needsYou], "\(all)")
    #expect(w.noticed && w.needsYou)
  }

  /// Back to normal for the clear stretch: one recovery with when it began; the next run is a new one and tells again.
  @Test func recoveryComesOnceAfterTheClearStretchAndTheNextRunTellsAgain() {
    var w = DeafWatch(noticeAfter: 60, needsYouAfter: 600)
    for s in stride(from: 0.0, through: 700, by: 1) { _ = w.observe(deaf: true, awake: s, wall: 5000 + s) }
    #expect(w.observe(deaf: false, awake: 701, wall: 5701).isEmpty)
    #expect(w.needsYou, "still flagged until the clear stretch has passed")
    #expect(w.observe(deaf: false, awake: 706, wall: 5706).isEmpty)
    #expect(w.observe(deaf: false, awake: 711, wall: 5711) == [.recovered(sinceWall: 5000)])
    #expect(!w.noticed && !w.needsYou && w.sinceWall == nil)
    #expect(w.observe(deaf: false, awake: 720, wall: 5720).isEmpty, "recovery is told once")
    for s in stride(from: 800.0, to: 860, by: 1) { _ = w.observe(deaf: true, awake: s, wall: 6000 + s) }
    #expect(w.observe(deaf: true, awake: 860, wall: 6860) == [.notice])
  }
}
