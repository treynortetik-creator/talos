import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Not running card")
struct NotRunningCardTests {
  @Test func aConversationThatCannotResumeOffersOnlyANewOne() {
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: true)).action == .startNewConversation)
    #expect(NotRunningCard.make(.failed(sentence: "x", retryCannotWork: false)).action == .tryAgain)
  }
}
