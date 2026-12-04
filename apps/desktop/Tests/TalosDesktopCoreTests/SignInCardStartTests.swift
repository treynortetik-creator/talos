import Foundation
import Testing

@testable import TalosDesktopCore

/// The menu's "Sign in to Claude again…" opens the card and the owner's click waits for the setup check to finish locating Claude. The
/// login starts when that check ENDS, whether or not Claude's path changed: a card the app opened by itself has usually found it already,
/// and a refresh to the same path used to leave the owner at the card's own Sign in button (a second click).
@Suite("Sign-in card: the owner's click starts the login when the refresh ends")
struct SignInCardStartTests {
  @Test func aRefreshThatFoundTheSameClaudeAsBeforeStillStartsTheLogin() {
    #expect(ClaudeSignInPlan.cardStart(claudePath: "/opt/tools/claude", signedIn: false, running: false) == .start(claude: "/opt/tools/claude"))
  }

  @Test func aSignedInStatusThatCouldNotBeReadStillStarts() {
    #expect(ClaudeSignInPlan.cardStart(claudePath: "/opt/tools/claude", signedIn: nil, running: false) == .start(claude: "/opt/tools/claude"))
  }

  @Test func aLoginAlreadyRunningIsNotStartedTwiceAndTheClickIsUsedUp() {
    #expect(ClaudeSignInPlan.cardStart(claudePath: "/opt/tools/claude", signedIn: false, running: true) == .drop)
  }

  @Test func alreadySignedInStartsNothingAndTheClickIsUsedUp() {
    #expect(ClaudeSignInPlan.cardStart(claudePath: "/opt/tools/claude", signedIn: true, running: false) == .drop)
  }

  @Test func noClaudeFoundYetKeepsTheClickWaitingForTheNextRefresh() {
    #expect(ClaudeSignInPlan.cardStart(claudePath: nil, signedIn: false, running: false) == .keepWaiting)
    #expect(ClaudeSignInPlan.cardStart(claudePath: nil, signedIn: nil, running: false) == .keepWaiting)
  }
}
