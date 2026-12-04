import Foundation
import Testing

@testable import TalosDesktopCore

/// Every not-running state of the menu has one plain reason line and one button, in words the owner reads.
@Suite("Not running card")
struct NotRunningCardTests {
  static let states: [NotRunningCard.State] = [
    .notStarted, .stoppedByOwner, .failed(sentence: "The agent couldn't start.", retryCannotWork: false),
    .failed(sentence: "The last conversation can't be resumed.", retryCannotWork: true), .blocked(safeToStartAnyway: true), .blocked(safeToStartAnyway: false),
    .waitingToStart(canStartAnyway: true), .tmuxUnanswered(sentence: TmuxUnansweredText.unanswered), .tmuxUnanswered(sentence: TmuxUnansweredText.resetFailed), .tmuxUnanswered(sentence: TmuxUnansweredText.unanswered, endsThreads: true), .checking,
  ]

  @Test(arguments: states) func oneReasonAndOneButton(_ s: NotRunningCard.State) {
    let c = NotRunningCard.make(s)
    #expect(!c.reason.isEmpty)
    #expect(c.button != nil && !(c.button ?? "").isEmpty, "\(s)")
    for bare in ["stopping", "not running"] { #expect(c.reason.lowercased() != bare) }
  }

  @Test func theBackgroundWindowStatesNameTheReasonAndTheReset() {
    let c = NotRunningCard.make(.tmuxUnanswered(sentence: TmuxUnansweredText.unanswered))
    #expect(c.reason.hasPrefix("Talos can't reach its background window, so your agent can't start or stop. "))
    #expect(c.action == .resetAndStart && c.button == "Reset and start")
    #expect(NotRunningCard.make(.waitingToStart(canStartAnyway: true)).action == .startAnyway)
    #expect(NotRunningCard.make(.waitingToStart(canStartAnyway: false)).action == nil)
    #expect(!NotRunningCard.make(.waitingToStop).reason.isEmpty && !NotRunningCard.make(.resetting).reason.isEmpty)
  }

  @Test func resetSaysItEndsWhatTalosRunsInTheBackgroundThenStartsTheAgent() {
    for s in [NotRunningCard.State.tmuxUnanswered(sentence: TmuxUnansweredText.unanswered), .tmuxUnanswered(sentence: TmuxUnansweredText.resetFailed)] {
      let r = NotRunningCard.make(s).reason
      #expect(r.contains("ends anything Talos is running in the background, then starts your agent"), "\(r)")
      #expect(r.contains("may still be running"), "\(r)")
    }
  }

  @Test func theLiveThreadsCaseSaysTheyEndToo() {
    let with = NotRunningCard.make(.tmuxUnanswered(sentence: TmuxUnansweredText.unanswered, endsThreads: true)).reason
    let without = NotRunningCard.make(.tmuxUnanswered(sentence: TmuxUnansweredText.unanswered, endsThreads: false)).reason
    #expect(with.contains("Your thread agents that are running will end too.") && !without.contains("thread agents"))
    #expect(with.contains("ends anything Talos is running in the background, then starts your agent"))
    #expect(NotRunningCard.make(.checking).action == .start && NotRunningCard.make(.checking).reason.contains("already running"))
  }

  @Test func aConversationThatCannotResumeOffersOnlyANewOne() {
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: true)).action == .startNewConversation)
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: false)).action == .tryAgain)
  }

  @Test func noEngineerWordReachesTheOwner() {
    var texts = TmuxUnansweredText.all
    for s in Self.states + [.waitingToStop, .resetting] {
      let c = NotRunningCard.make(s)
      texts.append(c.reason)
      if let b = c.button { texts.append(b) }
    }
    for t in texts { #expect(MacWords.forbiddenWords(in: t).isEmpty, "\(t)") }
    for t in texts { #expect(!t.lowercased().contains("terminal") && !t.lowercased().contains("tmux"), "\(t)") }
  }
}
