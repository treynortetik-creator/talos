import Foundation
import Testing

@testable import TalosDesktopCore

/// #1453: a resumed transcript redraws its old system line `∷ Login expired · Please run /login` above a normal input box. Only a live
/// sign-in screen counts (the footer row under the input box, or a Select with its cursor), never a line in the scrollback above.
@Suite("A stale login line in the scrollback is no sign-in prompt")
struct LoginScrollbackTests {
  static func stale() throws -> [String] { try RealScreens.rows("resumed-stale-login-expired", in: "synthetic") }

  @Test func theStaleLineAtRowTwoOfThirtyFourIsNoDialog() throws {
    let rows = try Self.stale()
    #expect(rows.count == 34 || rows.count == 35, "control: the pane is the 34-row capture shape (\(rows.count))")
    #expect(rows[1].contains("Login expired \u{00B7} Please run /login"), "control: the line is at row 2")
    #expect(DialogMatcher.classify(rows) == .loginExpired, "control: the whole-screen word match is what raised the stall")
    #expect(DialogMatcher.liveDialog(rows) == .none)
    #expect(DialogMatcher.liveClassify(rows) == .none)
    #expect(!DialogMatcher.liveClassify(rows).isDialog)
  }

  @Test func theRealNotLoggedInFooterIsStillTheSignInScreen() throws {
    let rows = try RealScreens.rows("login-not-logged-in")
    #expect(DialogMatcher.liveClassify(rows) == .loginExpired)
  }

  @Test func theFooterRowOfThatPaneSayingNotLoggedInIsLive() throws {
    var rows = try Self.stale()
    let last = try #require(rows.lastIndex { !$0.trimmingCharacters(in: .whitespaces).isEmpty })
    rows[last] += "      Not logged in \u{00B7} Run /login"
    #expect(DialogMatcher.liveClassify(rows) == .loginExpired)
  }

  @Test func otherPhraseDialogsQuotedInTheScrollbackAreNoDialogEither() throws {
    for quoted in ["Yes, I trust this folder", "New MCP server found in this project", DialogMatcher.Strings.bypass] {
      var rows = try Self.stale()
      rows[1] = "  " + quoted
      #expect(DialogMatcher.liveClassify(rows) == .none, "\(quoted)")
    }
  }

  // MARK: a bare login screen is live; only a phrase with a normal input box BELOW it is history

  @Test func aBareLoginScreenWithNoFrameRuleIsStillLive() {
    // the fake claude's login scenarios draw just this line: no rule, no box
    #expect(DialogMatcher.liveClassify([" Not logged in \u{00B7} Please run /login"]) == .loginExpired)
    #expect(DialogMatcher.liveClassify(["", "  Some earlier output", " Not logged in \u{00B7} Please run /login", ""]) == .loginExpired)
  }

  @Test func aPhraseWithNothingNormalBelowItIsLive() throws {
    var rows = try Self.stale()
    // the pane after the transcript is cleared by a full-screen login: no input box any more
    rows = Array(rows[0..<30]) + ["", " Not logged in \u{00B7} Please run /login"]
    #expect(DialogMatcher.liveClassify(rows) == .loginExpired)
  }

  @Test func theStaleFixtureAsAWorkerScreenIsNoLoginAndTheLineMayBeTyped() throws {
    let rows = try Self.stale()
    #expect(DialogMatcher.workerScreen(rows) == .none)
    #expect(
      PointerTyper.mayType(screen: DialogMatcher.workerScreen(rows), lastClientActivity: nil, now: 1000, draftPresent: false, boxVisible: PointerTyper.inputBox(rows: rows) != nil))
    #expect(DialogMatcher.workerScreen(try RealScreens.rows("login-not-logged-in")) == .loginExpired, "the real footer still blocks typing")
  }

  @Test func aPastOwnerPromptThatLooksLikeAnOptionIsHistoryToo() throws {
    var rows = try Self.stale()
    rows[3] = "\u{276F} 1. fix the relay"
    #expect(DialogMatcher.classify(rows) == .loginExpired || DialogMatcher.classify(rows) == .unknownSelection, "control")
    rows[1] = "  An ordinary line"
    #expect(DialogMatcher.classify(rows) == .unknownSelection, "control: the whole-screen read takes the old prompt for a question")
    #expect(DialogMatcher.liveClassify(rows) == .none)
    #expect(DialogMatcher.workerScreen(rows) == .none)
    // a real unknown question with no input box below it stays one
    let rule = String(repeating: "\u{2500}", count: 60)
    let question = [rule, " Pick one", "\u{276F} 1. First", "  2. Second", " Enter to confirm \u{00B7} Esc to cancel"]
    #expect(DialogMatcher.liveClassify(question) == .unknownSelection)
  }

  // MARK: Claude Code 2.1.346 panes (Tests/Fixtures/real-2.1.346-login)

  static func real(_ name: String) throws -> [String] { try RealScreens.rows(name, in: "real-2.1.346-login") }

  @Test func theRealRenewedPaneWithTheStaleLineAtRowTwoIsNoDialog() throws {
    let rows = try Self.real("renewed-stale-line-recovered")
    #expect(rows[1].contains("Login expired \u{00B7} Please run /login"), "control: row 2 is the stale line")
    #expect(PointerTyper.inputBox(rows: rows) != nil, "control: a normal box is drawn (its rules were padded back to 82)")
    #expect(DialogMatcher.classify(rows) == .loginExpired, "control: the whole-screen read is what raised the stall")
    #expect(DialogMatcher.liveClassify(rows) == .none)
    #expect(DialogMatcher.liveDialog(rows) == .none)
    #expect(DialogMatcher.workerScreen(rows) == .none)
  }

  @Test func theRealPaneAfterTheLineScrolledOffIsNoDialog() throws {
    let rows = try Self.real("renewed-line-scrolled-out")
    #expect(DialogMatcher.liveClassify(rows) == .none)
    #expect(DialogMatcher.liveDialog(rows) == .none)
  }

  @Test func aNotLoggedInStatusLineUnderANormalBoxIsLiveWhateverTheCase() throws {
    let live = try RealScreens.rows("login-expired-reconstructed", in: "synthetic")
    #expect(live.contains { $0.contains("Not logged in \u{00B7} run /login") }, "control: lower case `run`")
    #expect(live.contains { $0.hasPrefix("\u{2237} Login expired") }, "control: the transcript line is above the box too")
    #expect(PointerTyper.inputBox(rows: live) != nil, "control: a normal box is drawn")
    #expect(DialogMatcher.liveClassify(live) == .loginExpired)
    #expect(DialogMatcher.liveDialog(live) == .loginExpired, "the footer rule reads `run` in lower case too")
    #expect(DialogMatcher.workerScreen(live) == .loginExpired)
    // beside it, the hand-made stale fixture (normal footer, no `Not logged in`) is history
    #expect(DialogMatcher.liveClassify(try Self.stale()) == .none)
    #expect(DialogMatcher.liveDialog(try Self.stale()) == .none)
  }

  @Test func claudeCodesSignedOutHintAboveTheBoxIsLiveToo() throws {
    let rows = try RealScreens.rows("not-logged-in", in: "real-first-start-2.1.322")
    #expect(FirstStartScreens.notLoggedInHint(rows), "control: the real 2.1.322 hint row above the box")
    #expect(DialogMatcher.liveClassify(rows) == .loginExpired)
  }

  // MARK: the last message above a ready box is live (a real sign-in failure), an earlier one is history

  @Test func aRealSignInFailureAsTheLastMessageAboveAReadyBoxStaysLive() throws {
    let rows = try RealScreens.rows("token-refused-401", in: "real-first-start-2.1.322")
    #expect(PointerTyper.inputBox(rows: rows) != nil, "control: a ready box is drawn")
    #expect(DialogMatcher.classify(rows) == .loginExpired, "control: the phrase is on the screen")
    #expect(DialogMatcher.liveClassify(rows) == .loginExpired)
  }

  @Test func theRealStalePaneHasLaterMessagesBetweenTheLineAndTheBox() throws {
    let rows = try Self.real("renewed-stale-line-recovered")
    #expect(rows[1].hasPrefix("\u{2237} Login expired"))
    #expect(rows[7].hasPrefix("\u{23FA}") && rows[21].hasPrefix("\u{23FA}"), "control: Main's later messages start with the U+23FA bullet")
    #expect(DialogMatcher.liveClassify(rows) == .none)
  }

  @Test func aPastPromptFollowedByMainsAnswerIsHistoryButTheLastOneIsLive() {
    let rule = String(repeating: "\u{2500}", count: 60)
    let box = [rule, "\u{276F}\u{00A0}", rule, "  \u{23F5}\u{23F5} auto mode on (shift+tab to cycle)"]
    let answered = ["\u{276F} 1. fix the relay", "\u{23FA} Done, the relay is fixed.", ""] + box
    #expect(DialogMatcher.liveClassify(answered) == .none)
    #expect(DialogMatcher.workerScreen(answered) == .none)
    let login = ["\u{276F} hi", "\u{25CF} Please run /login \u{00B7} API Error: 401 Invalid bearer token", "\u{273B} Brewed for 1s", ""] + box
    #expect(DialogMatcher.liveClassify(login) == .loginExpired)
    let later = ["\u{25CF} Please run /login \u{00B7} API Error: 401", "\u{23FA} Back to normal.", ""] + box
    #expect(DialogMatcher.liveClassify(later) == .none)
  }

  @Test func theRealColdResumePanesAreNoDialog() throws {
    let tail = try Self.real("cold-resume-scrollback-tail")
    #expect(tail.filter { $0.hasPrefix("\u{2237} Login expired") }.count == 2, "control: the stale line twice, each followed by later messages")
    #expect(DialogMatcher.classify(tail) == .loginExpired, "control")
    #expect(DialogMatcher.liveClassify(tail) == .none)
    let s18 = try Self.real("cold-resume-18s")
    #expect(s18.contains { $0.contains("MCP server blocked by enterprise policy") }, "control: a third row under the box")
    #expect(PointerTyper.inputBox(rows: s18) != nil)
    #expect(DialogMatcher.liveClassify(s18) == .none)
    #expect(DialogMatcher.liveDialog(s18) == .none)
  }

  @Test func anInboundMessageLineStartsALaterMessageToo() {
    let rule = String(repeating: "\u{2500}", count: 60)
    let rows = ["\u{2237} Login expired \u{00B7} Please run /login", "\u{2190} talos-app \u{00B7} owner: reply with the word ok", "", rule, "\u{276F}\u{00A0}", rule]
    #expect(DialogMatcher.liveClassify(rows) == .none)
  }
}
