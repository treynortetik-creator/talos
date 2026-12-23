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

  // MARK: a bare login screen is live; only a phrase with a normal input box BELOW it is history

  // MARK: Claude Code 2.1.346 panes (Tests/Fixtures/real-2.1.346-login)

  static func real(_ name: String) throws -> [String] { try RealScreens.rows(name, in: "real-2.1.346-login") }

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

}
