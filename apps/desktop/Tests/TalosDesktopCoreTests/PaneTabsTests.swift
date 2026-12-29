import Foundation
import Testing

@testable import TalosDesktopCore

/// The agent's several questions at once, drawn as tabs (`PaneTabs`), read from real 2.1.332 captures (Tests/Fixtures/real-2.1.332-ask-tabs).
@Suite("Question tabs")
struct PaneTabsTests {
  static func rows(_ n: String) throws -> [String] { try RealScreens.rows(n, in: "real-2.1.332-ask-tabs") }

  static func question(_ n: String, freeTextAt: Int? = nil) throws -> PaneTabs.Question {
    guard case .question(let q)? = PaneTabs.read(rows: try rows(n), freeTextAt: freeTextAt) else { throw Missing(name: n) }
    return q
  }
  static func review(_ n: String) throws -> PaneTabs.Review {
    guard case .review(let r)? = PaneTabs.read(rows: try rows(n)) else { throw Missing(name: n) }
    return r
  }
  /// The bridge's word, and only its fresh word for this thread. The file name and the age are the protocol's.
  @Test func tabsAreWantedOnlyByAFreshFileForThatThread() throws {
    let path = NSTemporaryDirectory() + "talos-unit-tabs-wanted-\(UUID().uuidString.prefix(8)).json"
    defer { unlink(path) }
    let at = "2026-11-29T22:00:00.000Z"
    let t = try #require(ISOTime.parse(at))
    #expect(!TabsWanted.read(path: path, thread: "trip", now: t))
    try Data("{\"v\":1,\"thread_id\":\"trip\",\"at\":\"\(at)\"}".utf8).write(to: URL(fileURLWithPath: path))
    #expect(TabsWanted.read(path: path, thread: "trip", now: t) && TabsWanted.read(path: path, thread: "trip", now: t + 45))
    #expect(!TabsWanted.read(path: path, thread: "other", now: t))
    #expect(!TabsWanted.read(path: path, thread: "trip", now: t + 46) && !TabsWanted.read(path: path, thread: "trip", now: t - 61))
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../packages/protocol/src").standardizedFileURL
    let guardFiles = try String(contentsOf: root.appendingPathComponent("guard-files.ts"), encoding: .utf8)
    let dialogFiles = try String(contentsOf: root.appendingPathComponent("dialog-files.ts"), encoding: .utf8)
    #expect(guardFiles.contains("TABS_WANTED_FILE = '\(TabsWanted.fileName)'") && dialogFiles.contains("TABS_WANTED_MAX_AGE_MS = 45_000"))
  }

  struct Missing: Error { var name: String }

  /// A capture with the cursor moved to row `number`, as a person's Up or Down leaves it; on the free-text row (`field`) the footer gains the
  /// editor hint, as measured.
  static func parked(_ rows: [String], on number: Int, field: Bool = true) -> [String] {
    rows.map { row in
      var r = row
      if r.hasPrefix("\u{276F} "), PaneSelect.numbered(r) != nil { r = "  " + r.dropFirst(2) }
      if r.hasPrefix("  \(number). ") { r = "\u{276F} " + r.dropFirst(2) }
      return field ? r.replacingOccurrences(of: PaneTabs.footers[0], with: PaneTabs.footers[1]) : r
    }
  }

  @Test func theReviewScreenIsReadAndListsTheAnswersExactly() throws {
    let r = try Self.review("review-answered")
    #expect(r.header.answered == [true, true, true] && !r.unanswered && r.cursor == 0)
    let q = ["Which color do you prefer?", "Which size do you want?", "Which shape should it be?"]
    #expect(r.listed == PaneTabs.listing(questions: q, answers: ["Blue", "extra large please", "Round"]))
    #expect(r.listed != PaneTabs.listing(questions: q, answers: ["Red", "extra large please", "Round"]))
    #expect(try Self.review("review-unanswered").unanswered)
  }

  /// The review is compared without spaces or wrap bars, so two options that differ only in those could be taken for each other there.
  @Test func optionsThatReadAlikeWithoutSpacesAreRefused() throws {
    let t = try Self.rows("tab1")
    func with(_ a: String, _ b: String) -> [String] { t.map { $0.replacingOccurrences(of: "1. Red", with: "1. " + a).replacingOccurrences(of: "2. Blue", with: "2. " + b) } }
    #expect(PaneTabs.read(rows: with("a b", "a c")) != nil, "control")
    #expect(PaneTabs.read(rows: with("a b", "ab")) == nil)
    #expect(PaneTabs.read(rows: with("a  b", "a b")) == nil)
  }

  /// With the cursor on the free-text row a digit is typed into the field and an arrow edits it, so neither may go.
  @Test func noDigitOrArrowGoesWhileTheCursorIsInTheTextField() throws {
    let intent = KeyGuard.Intent.paneTabs(.init(signature: PaneTabs.signature(.question(try Self.question("tab1"))), cursor: 2))
    let parked = Self.parked(try Self.rows("tab1"), on: 3)
    guard case .question(let q)? = PaneTabs.read(rows: parked) else { throw Missing(name: "parked") }
    #expect(q.screen.cursor == q.screen.freeText, "control: the parked screen reads, with the cursor on the field")
    #expect(KeyGuard.refusal(parked, intent: intent) != nil)
  }

  @Test func aKeyForATabGoesOnlyOntoExactlyThatPage() throws {
    let one = try Self.question("tab1")
    let intent = KeyGuard.Intent.paneTabs(.init(signature: PaneTabs.signature(.question(one)), cursor: one.screen.cursor))
    #expect(KeyGuard.refusal(try Self.rows("tab1"), intent: intent) == nil)
    // a cursor somebody moved is another screen than the one the sender read
    #expect(KeyGuard.refusal(try Self.rows("tab1-cursor2"), intent: intent) != nil)
    for n in ["tab2", "tab2-after-pick1", "review-answered", "multiselect", "after-submit"] {
      #expect(KeyGuard.refusal(try Self.rows(n), intent: intent) != nil, "\(n)")
    }
    #expect(KeyGuard.refusal(try RealScreens.rows("askuser-select", in: "real-2.1.329"), intent: intent) != nil)
  }
}
