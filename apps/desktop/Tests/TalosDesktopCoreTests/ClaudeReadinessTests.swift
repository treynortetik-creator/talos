import Foundation
import Testing

@testable import TalosDesktopCore

@Suite struct ClaudeReadinessTests {
  @Test func parsesTheCommandsJson() throws {
    let json = """
      {"claude":{"found":true,"version":"2.2.0","minVersion":"2.1.0","tooOld":false,"install":{"phase":"installing","reason":null,"at":"2026-12-05T10:00:00Z"}},
       "account":{"signedIn":false,"planLabel":null,"problem":null,"tokenSource":"none"},"mainRuntime":"sdk","tmux":{"found":false,"optional":true}}
      """
    let f = try #require(ReadyFacts.parse(Data(json.utf8)))
    #expect(f.claude.found && f.claude.installPhase == "installing" && f.account?.signedIn == false)
    #expect(ClaudeReadiness.state(f) == .installing)
  }

  @Test func signInPollEndsOnlyOnTrueOrTimeout() {
    #expect(SignInPoll.verdict(signedIn: true, waited: 1) == .signedIn)
    #expect(SignInPoll.verdict(signedIn: false, waited: 1) == .keepWaiting)
    #expect(SignInPoll.verdict(signedIn: nil, waited: 1) == .keepWaiting, "null is unknown, never signed in")
    #expect(SignInPoll.verdict(signedIn: nil, waited: SignInPoll.limit) == .timedOut)
    #expect(SignInPoll.verdict(signedIn: false, waited: SignInPoll.limit + 1) == .timedOut)
    #expect(SignInPoll.verdict(signedIn: true, waited: SignInPoll.limit + 1) == .signedIn, "a last-moment yes still counts")
  }
}
