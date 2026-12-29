import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Sign-in card: the owner's click starts the login when the refresh ends")
struct SignInCardStartTests {
  @Test func aClickStartsTheLoginUnlessItRunsOrIsMadeAndWaitsWhileNoClaudeIsFound() {
    let start = { (path: String?, signedIn: Bool?, running: Bool) in ClaudeSignInPlan.cardStart(claudePath: path, signedIn: signedIn, running: running) }
    let claude = "/opt/tools/claude"
    #expect(start(claude, false, false) == .start(claude: claude))
    #expect(start(claude, nil, false) == .start(claude: claude), "a status that could not be read")
    #expect(start(claude, false, true) == .drop && start(claude, true, false) == .drop)
    #expect(start(nil, false, false) == .keepWaiting && start(nil, nil, false) == .keepWaiting)
  }

  @Test func aMainStoppedAtTheLoginIsStartedAfterTheSignInButNotOverTheOwnersStop() {
    let atLogin = Data(#"{"phase":"stopped","stopReason":"start_failed","needsYou":{"kind":"dialog","dialog":"login"}}"#.utf8)
    #expect(SdkMainStop.startsAfterSignIn(status: atLogin, stopMarker: nil))
    #expect(!SdkMainStop.startsAfterSignIn(status: atLogin, stopMarker: Data("2026-12-22T00:00:00Z\n".utf8)))
    #expect(!SdkMainStop.startsAfterSignIn(status: Data(#"{"phase":"stopped","stopReason":"user"}"#.utf8), stopMarker: nil))
  }
}
