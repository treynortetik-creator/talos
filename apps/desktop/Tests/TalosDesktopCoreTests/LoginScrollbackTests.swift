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
    #expect(DialogMatcher.classify(rows) == .loginExpired, "control: the whole-screen word match is what raised the stall")
    #expect(DialogMatcher.liveDialog(rows) == .none)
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
}
