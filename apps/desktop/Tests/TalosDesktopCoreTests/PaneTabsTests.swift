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
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../../packages/protocol/src/dialog-files.ts")
    let ts = try String(contentsOf: root.standardizedFileURL, encoding: .utf8)
    #expect(ts.contains("TABS_WANTED_FILE = '\(TabsWanted.fileName)'") && ts.contains("TABS_WANTED_MAX_AGE_MS = 45_000"))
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

  @Test func eachTabIsReadWithItsHeaderQuestionAndRows() throws {
    let one = try Self.question("tab1")
    #expect(one.header.labels == ["Color", "Size", "Shape"] && one.header.answered == [false, false, false])
    #expect(one.screen.subject == "Which color do you prefer?")
    #expect(one.screen.rows.map(\.label) == ["Red", "Blue", "Type something.", "Chat about this"])
    #expect(PaneSelect.offered(one.screen) == ["Red", "Blue", "Other\u{2026}"] && one.screen.freeText == 2 && one.screen.cursor == 0)
    let two = try Self.question("tab2")
    #expect(two.screen.subject == "Which size do you want?" && PaneSelect.offered(two.screen) == ["Small", "Medium", "Large", "Other\u{2026}"])
    #expect(try Self.question("tab3").screen.subject == "Which shape should it be?")
  }

  @Test func theAnsweredMarksAreReadAndAreNotPartOfWhichQuestionItIs() throws {
    let after = try Self.question("tab2-after-pick1")
    #expect(after.header.answered == [true, false, false])
    let fresh = try Self.question("tab2")
    #expect(after.identity == fresh.identity)
    #expect(PaneTabs.signature(.question(after)) != PaneTabs.signature(.question(fresh)))
    // the cursor is not part of either
    let moved = try Self.question("tab1-cursor2"), still = try Self.question("tab1")
    #expect(PaneTabs.signature(.question(moved)) == PaneTabs.signature(.question(still)))
  }

  @Test func theFocusedFieldIsTheSameTabAndShowsWhatWasTyped() throws {
    let focused = try Self.question("tab2-field-focused", freeTextAt: 3)
    let two = try Self.question("tab2")
    #expect(focused.screen.cursor == 3 && focused.identity == two.identity)
    let typed = try Self.question("tab2-typed", freeTextAt: 3)
    #expect(typed.screen.typed == "extra large please" && PaneTabs.signature(.question(typed)) == PaneTabs.signature(.question(focused)))
    // without knowing which row is the field, typed words are a row no card was made for
    #expect(PaneTabs.read(rows: try Self.rows("tab2-typed")) == nil)
  }

  @Test func theReviewScreenIsReadAndListsTheAnswersExactly() throws {
    let r = try Self.review("review-answered")
    #expect(r.header.answered == [true, true, true] && !r.unanswered && r.cursor == 0)
    let q = ["Which color do you prefer?", "Which size do you want?", "Which shape should it be?"]
    #expect(r.listed == PaneTabs.listing(questions: q, answers: ["Blue", "extra large please", "Round"]))
    #expect(r.listed != PaneTabs.listing(questions: q, answers: ["Red", "extra large please", "Round"]))
    #expect(try Self.review("review-unanswered").unanswered)
  }

  @Test func aLongQuestionBehindItsBarIsReadAsOneText() throws {
    let q = try Self.question("long-120")
    #expect(q.screen.subject == "Which color do you prefer for the main dashboard header area, given that the rest of the page stays as it is today and nobody has complained about it?")
    #expect(q.header.labels == ["Header color", "Window size", "Outline shape", "Release day"])
  }

  @Test func checkboxQuestionsAndCutOffTabNamesStayAtTheMac() throws {
    for n in ["multiselect", "long-60", "long-30"] { #expect(PaneTabs.read(rows: try Self.rows(n)) == nil, "\(n)") }
    #expect(PaneTabs.read(rows: try Self.rows("after-submit")) == nil)
  }

  /// An answered tab marks the chosen row (`Blue ✔`); such a tab is never offered or typed into, and its row is not read as another option's name.
  @Test func anAlreadyAnsweredTabIsNotRead() throws {
    for n in ["tab1-answered", "tab2-answered-typed"] { #expect(PaneTabs.read(rows: try Self.rows(n)) == nil, "\(n)") }
  }

  @Test func aGarbledOrPartialTabScreenIsRefused() throws {
    let t = try Self.rows("tab1"), r = try Self.rows("review-answered")
    for part in ["Submit  \u{2192}", "Which color", "Red", "2. Blue", "3. Type something.", "4. Chat about this", "Enter to select"] {
      #expect(PaneTabs.read(rows: t.filter { !$0.contains(part) }) == nil, "\(part)")
    }
    for (from, to) in [
      ("  2. Blue", "\u{276F} 2. Blue"), ("  2. Blue", "  3. Blue"), ("\u{2714} Submit", "Submit"), ("\u{2610} Size", "? Size"),
      ("Tab/Arrow keys to navigate", "\u{2191}/\u{2193} to navigate"), ("  \u{2192}", ""), ("Which color do you prefer?", "Which color do you pre\u{2026}"),
    ] {
      #expect(PaneTabs.read(rows: t.map { $0.replacingOccurrences(of: from, with: to) }) == nil, "\(from)")
    }
    for part in ["Review your answers", "1. Submit answers", "2. Cancel", "\u{2714} Submit"] {
      #expect(PaneTabs.read(rows: r.filter { !$0.contains(part) }) == nil, "review without \(part)")
    }
    // half drawn: any prefix of the screen is no page
    let last = try #require(t.lastIndex { $0.contains("Enter to select") })
    for n in 0..<last { #expect(PaneTabs.read(rows: Array(t.prefix(n))) == nil, "first \(n) rows") }
  }

  /// The review is compared without spaces or wrap bars, so two options that differ only in those could be taken for each other there.
  @Test func optionsThatReadAlikeWithoutSpacesAreRefused() throws {
    let t = try Self.rows("tab1")
    func with(_ a: String, _ b: String) -> [String] { t.map { $0.replacingOccurrences(of: "1. Red", with: "1. " + a).replacingOccurrences(of: "2. Blue", with: "2. " + b) } }
    #expect(PaneTabs.read(rows: with("a b", "a c")) != nil, "control")
    #expect(PaneTabs.read(rows: with("a b", "ab")) == nil)
    #expect(PaneTabs.read(rows: with("a  b", "a b")) == nil)
  }

  @Test func theOneQuestionReaderAndTheTabReaderNeverReadEachOthersScreens() throws {
    for n in ["tab1", "tab2", "review-answered", "long-120"] { #expect(PaneSelect.read(rows: try Self.rows(n)) == nil, "\(n)") }
    for n in ["askuser-select", "askuser-field-focused", "bash-permission"] {
      #expect(PaneTabs.read(rows: try RealScreens.rows(n, in: "real-2.1.329")) == nil, "\(n)")
    }
  }

  /// A tab screen that gets no card is still named as several questions, so the thread's line says where to answer.
  @Test func aRealTabScreenIsNamedAsSeveralQuestions() throws {
    for n in ["tab1", "multiselect"] {
      let p = try #require(PromptDetector.detect(try Self.rows(n)), "\(n)")
      #expect(PaneSelect.isMultiQuestion(p.region), "\(n)")
    }
  }

  /// With the cursor on the free-text row a digit is typed into the field and an arrow edits it, so neither may go.
  @Test func noDigitOrArrowGoesWhileTheCursorIsInTheTextField() throws {
    let intent = KeyGuard.Intent.paneTabs(.init(signature: PaneTabs.signature(.question(try Self.question("tab1"))), cursor: 2))
    let parked = Self.parked(try Self.rows("tab1"), on: 3)
    guard case .question(let q)? = PaneTabs.read(rows: parked) else { throw Missing(name: "parked") }
    #expect(q.screen.cursor == q.screen.freeText, "control: the parked screen reads, with the cursor on the field")
    #expect(KeyGuard.refusal(parked, intent: intent) != nil)
  }

  @Test func theReviewsCursorIsPartOfTheScreenAKeyWasMeantFor() throws {
    let rows = try Self.rows("review-answered")
    let intent = KeyGuard.Intent.paneTabs(.init(signature: PaneTabs.signature(.review(try Self.review("review-answered"))), cursor: 0))
    #expect(KeyGuard.refusal(rows, intent: intent) == nil)
    let moved = rows.map { $0.replacingOccurrences(of: "\u{276F} 1. Submit", with: "  1. Submit").replacingOccurrences(of: "  2. Cancel", with: "\u{276F} 2. Cancel") }
    guard case .review(let r)? = PaneTabs.read(rows: moved) else { throw Missing(name: "moved") }
    #expect(r.cursor == 1, "control")
    #expect(KeyGuard.refusal(moved, intent: intent) != nil)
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
