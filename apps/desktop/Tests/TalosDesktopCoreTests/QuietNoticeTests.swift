import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Quiet notices")
struct QuietNoticeTests {
  static func screen(_ name: String, swap: [(String, String)] = []) throws -> [String] {
    var rows = try RealScreens.rows(name, in: "synthetic")
    for (old, new) in swap {
      #expect(rows.contains { $0.contains(old) }, "not in the screen: \(old)")
      rows = rows.map { $0.replacingOccurrences(of: old, with: new) }
    }
    return rows
  }

  @Test func theCompactQuestionIsAnsweredKeepEvenThoughItsTitleEndsInAnEllipsis() throws {
    let s = try #require(PaneSelect.read(rows: try Self.screen("autocompact-offer")))
    let row = try #require(QuietNotice.safeRow(s))
    #expect(s.rows[row].label == "Keep 1M" && s.rows[row].number == 2)
  }

  @Test func aQuestionWithNoNoChangeRowOrAnExtraOneIsNotAnsweredButStillRead() throws {
    // no "Not now" row: nothing is pressed
    let noRow = try Self.screen("renderer-offer", swap: [("2. Not now", "2. Maybe tomorrow")])
    let a = try #require(PaneSelect.read(rows: noRow), "no card at all would be the original symptom")
    #expect(QuietNotice.safeRow(a) == nil)
    // two rows that could be the no-change one: ambiguous. Its title ends in an ellipsis, which the generic menu refuses: it is still a card
    let two = try Self.screen("autocompact-offer", swap: [("  2. Keep 1M", "  2. Keep 1M\n  3. Keep 400k")]).flatMap { $0.components(separatedBy: "\n") }
    let b = try #require(PaneSelect.read(rows: two), "no card at all would be the original symptom")
    #expect(QuietNotice.safeRow(b) == nil && b.rows.map(\.label) == ["Apply", "Keep 1M", "Keep 400k"])
    // other wording on the rows
    let worded = try Self.screen("autocompact-offer", swap: [("1. Apply", "1. Compact earlier"), ("2. Keep 1M", "2. Stay as it is")])
    let c = try #require(PaneSelect.read(rows: worded))
    #expect(QuietNotice.safeRow(c) == nil)
  }
}
