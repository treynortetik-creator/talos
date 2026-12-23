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

}

/// A refusal that outlasts a blip says the refused status parts once, masked and bounded (issue 2105).
@Suite("The refused parts in the key refusal log")
struct RefusalRowTextTests {
  private let fields = ["thread": "talos", "intent": "box-empty", "why": "row_under_box"]
  private typealias Part = (shape: String, part: String)

  /// `n` refusals of the same key, each followed by the call the guard's caller makes; the lines `partsText` gave.
  private func run(_ log: inout RefusalLog, _ n: Int, parts: [Part] = [("21:aNsp", "status 21 chars here")]) -> [RefusalLog.Say] {
    var out: [RefusalLog.Say] = []
    for _ in 0..<n {
      _ = log.refused(fields)
      if let s = log.partsText(parts) { out.append(s) }
    }
    return out
  }

  @Test func tokensEmailsAndSecretValuesAreMaskedAndTwoPartsOf24AreTheMost() throws {
    var log = RefusalLog()
    let parts: [Part] = [
      ("40:aNsp", "tok abc123def456ghi4 mail alex@example.com"),
      ("30:aNsp", "api_key=longsecretvalue and key: anothersecret99"),
      ("9:a", "third part is never said"),
    ]
    let said = try #require(run(&log, RefusalLog.rowTextAfter, parts: parts).first)
    let v = try #require(said.fields["parts"])
    for secret in ["abc123def456ghi4", "alex@example.com", "longsecretvalue", "anothersecret99", "third part"] {
      #expect(!v.contains(secret), "\(secret) in \(v)")
    }
    #expect(v.contains("***") && v.contains("40:aNsp") && v.contains("30:aNsp") && !v.contains("9:a"), Comment(rawValue: v))
    #expect(RefusalLog.masked("a plain status 12 left") == "a plain status 12 left", "short digits and plain words stay")
    #expect(RefusalLog.masked("abcdefghij is no token") == "abcdefghij is no token", "8+ letters without a digit stay")
    let long = String(repeating: "word ", count: 20)
    var l2 = RefusalLog()
    let cut = try #require(run(&l2, RefusalLog.rowTextAfter, parts: [("100:aNsp", long)]).first)
    #expect(cut.fields["parts"] == "\"100:aNsp " + String(long.prefix(RefusalLog.partTextMax)) + "\"")
  }

  @Test func upperCaseOrNonAsciiIsShapeOnly() throws {
    var log = RefusalLog()
    let said = try #require(run(&log, RefusalLog.rowTextAfter, parts: [("7:aAs", "Press Y"), ("5:asu", "caf\u{E9} ok")]).first)
    #expect(said.fields["parts"] == "\"7:aAs | 5:asu\"")
  }

}
