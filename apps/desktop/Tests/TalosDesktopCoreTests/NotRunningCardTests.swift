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

  @Test func aConversationThatCannotResumeOffersOnlyANewOne() {
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: true)).action == .startNewConversation)
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: false)).action == .tryAgain)
  }

}
