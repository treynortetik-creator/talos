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

  /// #1818: the window never says "signed out" beside "Claude is signed in.", and says nothing while it can't tell.
  @Test func theWindowSaysSignedOutOnlyWhenClaudeIs() {
    #expect(ClaudeSignInPlan.cardSentence(authSignedIn: true, needed: false) == OnboardingText.signInNotNeededSentence)
    #expect(ClaudeSignInPlan.cardSentence(authSignedIn: false, needed: false) == OnboardingText.signInAgainSentence)
    #expect(ClaudeSignInPlan.cardSentence(authSignedIn: true, needed: true) == OnboardingText.signInAgainSentence)
    #expect(ClaudeSignInPlan.cardSentence(authSignedIn: nil, needed: false) == nil)
  }

  @Test func noClaudeFoundYetKeepsTheClickWaitingForTheNextRefresh() {
    #expect(ClaudeSignInPlan.cardStart(claudePath: nil, signedIn: false, running: false) == .keepWaiting)
    #expect(ClaudeSignInPlan.cardStart(claudePath: nil, signedIn: nil, running: false) == .keepWaiting)
  }

  /// #2440: status says "signed in" for a revoked token. With the agent seen signed out, the click and the button still start a login.
  @Test func anAgentSeenSignedOutStartsTheLoginThoughStatusSaysSignedIn() {
    #expect(
      ClaudeSignInPlan.cardStart(claudePath: "/opt/tools/claude", signedIn: true, running: false, needed: true)
        == .start(claude: "/opt/tools/claude"))
    #expect(ClaudeSignInPlan.showsButton(authSignedIn: true, outcome: nil, running: false, needed: true))
  }

  /// #2440: an SDK Main that stopped at the login question is started once the sign-in is made; the owner's own Stop still holds.
  @Test func aMainStoppedAtTheLoginIsStartedAfterTheSignInButNotOverTheOwnersStop() {
    let atLogin = Data(#"{"phase":"stopped","stopReason":"start_failed","needsYou":{"kind":"dialog","dialog":"login"}}"#.utf8)
    #expect(SdkMainStop.startsAfterSignIn(status: atLogin, stopMarker: nil))
    #expect(!SdkMainStop.startsAfterSignIn(status: atLogin, stopMarker: Data("2026-12-22T00:00:00Z\n".utf8)))
    #expect(!SdkMainStop.startsAfterSignIn(status: Data(#"{"phase":"stopped","stopReason":"user"}"#.utf8), stopMarker: nil))
  }
}
