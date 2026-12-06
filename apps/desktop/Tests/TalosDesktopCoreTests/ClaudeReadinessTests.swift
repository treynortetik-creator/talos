import Foundation
import Testing

@testable import TalosDesktopCore

/// The Claude row's truth table. It mirrors `claudeRowState` in apps/web/src/features/agent-config/readiness.ts line for line: the first
/// matching rule wins, in the same order. A change to one list must change the other.
@Suite struct ClaudeReadinessTests {
  private func facts(
    found: Bool = true, tooOld: Bool? = false, install: String? = nil, signedIn: Bool? = true, problem: String? = nil, account: Bool = true
  ) -> ReadyFacts {
    ReadyFacts(
      claude: .init(found: found, version: found ? "2.2.0" : nil, tooOld: tooOld, installPhase: install),
      account: account ? .init(signedIn: signedIn, planLabel: "Claude Max Subscription", problem: problem) : nil)
  }

  @Test func noDataIsChecking() { #expect(ClaudeReadiness.state(nil) == .checking) }

  @Test func theTruthTable() {
    let rows: [(String, ReadyFacts, ClaudeRowState)] = [
      ("install running: checking", facts(found: false, install: "checking"), .installing),
      ("install running: installing", facts(install: "installing"), .installing),
      ("install running: verifying", facts(install: "verifying"), .installing),
      ("a running install wins over signed out", facts(tooOld: true, install: "installing", signedIn: false, problem: "x"), .installing),
      ("a finished install says nothing", facts(install: "done"), .ready),
      ("a failed install says nothing by itself", facts(install: "failed"), .ready),
      ("an unknown phase says nothing", facts(install: "weird"), .ready),
      ("not found", facts(found: false), .install),
      ("not found wins over signed out", facts(found: false, signedIn: false), .install),
      ("too old", facts(tooOld: true), .update),
      ("too old wins over signed out", facts(tooOld: true, signedIn: false), .update),
      ("too old unknown does not count", facts(tooOld: nil), .ready),
      ("signed out", facts(signedIn: false), .signIn),
      ("signed out wins over a problem", facts(signedIn: false, problem: "Use your own login."), .signIn),
      ("sign-in unknown (null) does not count", facts(signedIn: nil), .ready),
      ("a problem", facts(problem: "Talos needs your own Claude login."), .attention),
      ("no account report at all", facts(account: false), .ready),
      ("ready", facts(), .ready),
    ]
    for (name, f, want) in rows { #expect(ClaudeReadiness.state(f) == want, Comment(rawValue: name)) }
  }

  @Test func parsesTheCommandsJson() throws {
    let json = """
      {"claude":{"found":true,"version":"2.2.0","minVersion":"2.1.0","tooOld":false,"install":{"phase":"installing","reason":null,"at":"2026-12-05T10:00:00Z"}},
       "account":{"signedIn":false,"planLabel":null,"problem":null,"tokenSource":"none"},"mainRuntime":"sdk","tmux":{"found":false,"optional":true}}
      """
    let f = try #require(ReadyFacts.parse(Data(json.utf8)))
    #expect(f.claude.found && f.claude.installPhase == "installing" && f.account?.signedIn == false)
    #expect(ClaudeReadiness.state(f) == .installing)
  }

  @Test func parsesAnOlderCommandWithNoInstallField() throws {
    let json = #"{"claude":{"found":false,"version":null,"minVersion":"2.1.0","tooOld":null},"account":{"signedIn":null,"problem":null}}"#
    let f = try #require(ReadyFacts.parse(Data(json.utf8)))
    #expect(f.claude.installPhase == nil)
    #expect(ClaudeReadiness.state(f) == .install)
  }

  @Test func nullSignedInStaysNull() throws {
    let json = #"{"claude":{"found":true,"version":"2.2.0","tooOld":false},"account":{"signedIn":null,"problem":null}}"#
    #expect(try #require(ReadyFacts.parse(Data(json.utf8))).account?.signedIn == nil)
  }

  @Test func garbageIsNoData() {
    #expect(ReadyFacts.parse(Data("not json".utf8)) == nil)
    #expect(ReadyFacts.parse(Data("{}".utf8)) == nil)
    #expect(ReadyFacts.parse(Data()) == nil)
  }

  @Test func startOnlyWhenReady() {
    for s in [ClaudeRowState.checking, .installing, .install, .update, .signIn, .attention] { #expect(!s.allowsStart) }
    #expect(ClaudeRowState.ready.allowsStart)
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
