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

  @Test func resetSaysItEndsWhatTalosRunsInTheBackgroundThenStartsTheAgent() {
    for s in [NotRunningCard.State.tmuxUnanswered(sentence: TmuxUnansweredText.unanswered), .tmuxUnanswered(sentence: TmuxUnansweredText.resetFailed)] {
      let r = NotRunningCard.make(s).reason
      #expect(r.contains("ends anything Talos is running in the background, then starts your agent"), "\(r)")
      #expect(r.contains("may still be running"), "\(r)")
    }
  }

  @Test func aConversationThatCannotResumeOffersOnlyANewOne() {
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: true)).action == .startNewConversation)
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: false)).action == .tryAgain)
  }

}
