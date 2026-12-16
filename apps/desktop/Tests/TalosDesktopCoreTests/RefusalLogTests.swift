import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// A refusal that will not change by itself is said once, not once per tick (issue 1586).
@Suite("The key refusal log")
struct RefusalLogTests {
  /// What the worker side does each tick: the guard reads the screen, and a refusal goes through the log.
  private func tick(_ log: inout RefusalLog, _ rows: [String], thread: String = "trip") -> (lines: [RefusalLog.Say], refused: Bool) {
    guard let why = KeyGuard.refusal(rows, intent: .box(.empty)) else { return (log.allowed(), false) }
    return (log.refused(["thread": thread, "intent": "box-empty", "why": why.why]), true)
  }

  @Test func aRowUnderTheBoxForManyTicksIsOneLineThenItGoesThrough() throws {
    let stuck = try RealScreens.rows("unknown-menu-under-box", in: "synthetic")
    let idle = try RealScreens.rows("empty-input", in: "real-2.1.318")
    var log = RefusalLog()
    var said: [RefusalLog.Say] = []
    for _ in 0..<3600 {
      let t = tick(&log, stuck)
      #expect(t.refused, "the guard still refuses every tick: it is not weakened")
      said += t.lines
    }
    // one refusal line, and a summary every 600 ticks (R1-1): 7 lines for an hour of ticks, not 3600
    #expect(said.filter { $0.event == "key_refused" }.count == 1 && said.count == 7, "\(said.count)")
    #expect(said.first == .init(event: "key_refused", fields: ["thread": "trip", "intent": "box-empty", "why": "row_under_box"]))
    // the row goes away: the key goes through, and the run's repeats are told once
    let t = tick(&log, idle)
    #expect(!t.refused, "the intent goes through when the screen is fine")
    #expect(t.lines.isEmpty, "the last summary came with the 3600th refusal: nothing left to tell: \(t.lines)")
    #expect(tick(&log, idle).lines.isEmpty)
    // refused again later: said again (a new run)
    #expect(tick(&log, stuck).lines.count == 1)
  }

  @Test func aDifferentReasonIsANewLineAndClosesTheRun() {
    var log = RefusalLog()
    let a = ["thread": "t", "intent": "box-empty", "why": "row_under_box"]
    let b = ["thread": "t", "intent": "box-empty", "why": "no_input_box"]
    #expect(log.refused(a).count == 1)
    #expect(log.refused(a).isEmpty)
    let next = log.refused(b)
    #expect(next.map(\.event) == ["key_refused_repeats", "key_refused"], "\(next)")
    #expect(next[0].fields["count"] == "1" && next[0].fields["why"] == "row_under_box")
    #expect(log.refused(b).isEmpty)
  }

  /// R1-1: a refusal that never ends says so every `summaryEvery` refusals, and the run stays open.
  @Test func aRefusalThatNeverEndsIsToldEverySoOften() {
    var log = RefusalLog()
    let a = ["thread": "t", "intent": "box-empty", "why": "row_under_box"]
    var said: [RefusalLog.Say] = []
    for _ in 0..<1200 { said += log.refused(a) }
    let summaries = said.filter { $0.event == "key_refused_repeats" }
    #expect(said.count == 3 && summaries.count == 2, "\(said)")
    #expect(summaries.allSatisfy { $0.fields["still"] == "1" }, "\(summaries)")
    #expect(log.refused(a).isEmpty, "the run is still open")
  }

  /// R1-2: an episode that ends (the pointer settled, the thread left, Main restarted) ends the run: the same reason after it is said fresh.
  @Test func anEndedEpisodeStartsAFreshRun() {
    var log = RefusalLog()
    let a = ["thread": "t", "intent": "box-empty", "why": "row_under_box"]
    #expect(log.refused(a).count == 1)
    #expect(log.refused(a).isEmpty)
    let closing = log.allowed()  // the episode's end
    #expect(closing.count == 1 && closing[0].fields["count"] == "1" && closing[0].fields["still"] == nil)
    #expect(log.refused(a) == [.init(event: "key_refused", fields: a)], "a fresh key_refused line")
  }
}
