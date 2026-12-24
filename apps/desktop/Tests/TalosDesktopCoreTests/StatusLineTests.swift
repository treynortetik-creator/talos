import Foundation
import Testing

@testable import TalosDesktopCore

/// The one status line under the menu bar head: first match wins. The serious harm is a broken agent that reads "Talos is working".
@Suite("Menu status line")
struct StatusLineTests {
  typealias F = StatusMenuModel.Facts

  static func facts(_ edit: (inout F) -> Void) -> F {
    var f = F()
    edit(&f)
    return f
  }

  /// One row per rule, in the order they win.
  static let rows: [(edit: @Sendable (inout F) -> Void, line: String, fix: StatusMenuModel.Fix?)] = [
    ({ $0.quitStopping = true }, "Talos is stopping your agent\u{2026}", nil),
    ({ $0.setupNeeded = true }, "Talos isn't set up yet", .setUp),
    ({ $0.configUnreadable = true }, "Something needs a look", .seeAgent),
    ({ $0.blocked = true }, "Another agent is using your account", .seeBlocked),
    ({ $0.agent = .off }, "Your agent is off", .startAgent),
    ({ $0.agent = .waitingToStart }, "Talos is starting your agent\u{2026}", nil),
    ({ $0.agent = .stopping }, "Talos is stopping your agent\u{2026}", nil),
    ({ $0.agent = .stopped }, "Your agent has stopped", .seeAgent),
    ({ $0.agent = .notAnswering }, "Your agent isn't answering", .seeAgent),
    ({ $0.signedOut = true }, "Your agent is signed out of Claude", .signIn),
    ({ $0.notConnected = true }, "This Mac isn't connected", .connectMac),
    ({ $0.serverUnreachable = true }, "Talos can't reach its server", .tryAgain),
    ({ $0.takenOver = true }, "Another copy of Talos took over", .seeAgent),
    ({ $0.phoneCut = true }, "Your phone can't reach your agent", nil),
    ({ $0.needsYouHere = true }, "Your agent needs you on this Mac", .seeAgent),
    ({ $0.agent = .starting }, "Talos is starting your agent\u{2026}", nil),
    ({ $0.badge = 1 }, "1 thing is waiting for you", .showWaiting),
    ({ $0.needsALook = true }, "Something needs a look", .seeAgent),
    ({ $0.checking = true }, "Talos is checking the connection\u{2026}", nil),
    ({ _ in }, "Talos is working", nil),
  ]

  @Test func eachRuleSaysItsLine() {
    for row in Self.rows {
      let s = StatusMenuModel.status(Self.facts(row.edit))
      #expect(s.line == row.line && s.fix == row.fix, "\(row.line): got \(s.line)")
      #expect(s.line.count <= 45, "\(s.line)")
      #expect(MacWords.forbiddenWords(in: s.line).isEmpty, "\(s.line)")
    }
  }

  /// With two things wrong, the earlier rule wins: every rule against every later one that can hold with it.
  @Test func theEarlierRuleWins() {
    for (i, first) in Self.rows.enumerated() {
      for later in Self.rows.dropFirst(i + 1) {
        var both = Self.facts(later.edit)
        first.edit(&both)  // the earlier rule is laid on last, so it keeps the field they share
        // the one exception: nothing can reach an agent that is still starting, so a cut phone is not said then
        let startingHidesThePhone = first.line == "Your phone can't reach your agent" && later.line == "Talos is starting your agent\u{2026}"
        let wins = startingHidesThePhone ? later.line : first.line
        #expect(StatusMenuModel.status(both).line == wins, "\(first.line) against \(later.line)")
      }
    }
  }

  @Test func restartIsNotOfferedBesideAStart() {
    #expect(!StatusMenuModel.showsRestart(configured: true, fix: .startAgent))
    #expect(!StatusMenuModel.showsRestart(configured: false, fix: nil))
    for fix in StatusMenuModel.Fix.allCases where fix != .startAgent {
      #expect(StatusMenuModel.showsRestart(configured: true, fix: fix), Comment(rawValue: "\(fix)"))
    }
    #expect(StatusMenuModel.showsRestart(configured: true, fix: nil))
  }

  static func sdk(_ json: String, running: Bool, stuck: Bool = false, downFor: Double = 0) -> (agent: StatusMenuModel.Agent, signedOut: Bool) {
    StatusMenuModel.sdkAgent(status: Data(json.utf8), running: running, stuck: stuck, helperProblem: false, downFor: downFor)
  }

  static func line(_ sdk: (agent: StatusMenuModel.Agent, signedOut: Bool)) -> String {
    StatusMenuModel.status(facts { $0.agent = sdk.agent; $0.signedOut = sdk.signedOut }).line
  }

  @Test func anSdkAgentAtTheLoginQuestionNeverReadsWorking() {
    let s = Self.sdk(#"{"phase":"running","needsYou":{"kind":"dialog","dialog":"login"}}"#, running: true)
    #expect(Self.line(s) == "Your agent is signed out of Claude")
  }

  @Test func aStartingAgentIsNotSaidToBeOutOfThePhonesReach() {
    let starting = Self.facts { $0.phoneCut = true; $0.agent = .starting }
    #expect(StatusMenuModel.status(starting).line == "Talos is starting your agent\u{2026}")
    let asking = Self.facts { $0.phoneCut = true; $0.agent = .starting; $0.needsYouHere = true }
    #expect(StatusMenuModel.status(asking).line == "Your phone can't reach your agent")
  }

  /// The published phase is read before the live process.
  @Test func thePhaseBeatsALiveProcess() {
    #expect(Self.sdk(#"{"phase":"blocked"}"#, running: true).agent == .notAnswering)
    #expect(Self.sdk(#"{"phase":"waiting_to_restart"}"#, running: true).agent == .starting)
    #expect(Self.sdk(#"{"phase":"starting"}"#, running: true).agent == .starting)
    #expect(Self.sdk(#"{"phase":"running"}"#, running: true).agent == .up)
    #expect(Self.sdk(#"{"phase":"running"}"#, running: true, stuck: true).agent == .notAnswering)
  }

  @Test func anAgentJustGoneReadsStartingBeforeNotAnswering() {
    for phase in ["running", "idle"] {
      let json = #"{"phase":"\#(phase)"}"#
      #expect(Self.sdk(json, running: false, downFor: 0).agent == .starting, Comment(rawValue: phase))
      #expect(Self.sdk(json, running: false, downFor: 59).agent == .starting, Comment(rawValue: phase))
      #expect(Self.sdk(json, running: false, downFor: 60).agent == .notAnswering, Comment(rawValue: phase))
    }
    #expect(Self.sdk(#"{"phase":"blocked"}"#, running: false).agent == .notAnswering)
    #expect(Self.sdk(#"{"phase":"running"}"#, running: true, stuck: true).agent == .notAnswering)
    var clock = StatusMenuModel.DownClock()
    #expect(clock.downFor(running: false, now: 100) == 0)
    #expect(clock.downFor(running: false, now: 170) == 70)
    #expect(clock.downFor(running: true, now: 171) == 0)
    #expect(clock.downFor(running: false, now: 200) == 0, "running again starts the count over")
  }

  @Test func oneFailedCheckOfTheServerSaysNothingAndTwoDo() {
    var checks = StatusMenuModel.RelayChecks()
    #expect(checks.answered(ok: false) == StatusMenuModel.RelayChecks.retrySeconds)
    #expect(!checks.unreachable)
    #expect(checks.answered(ok: false) == nil, "one recheck waits at a time")
    #expect(checks.unreachable)
    checks.retrying()
    #expect(checks.answered(ok: false) != nil, "while it stays down it is asked again")
    #expect(checks.answered(ok: true) == nil)
    #expect(!checks.unreachable)
  }

  @Test func theMenuHasTheEntryThePageNamesInTheSameWords() throws {
    let page = try String(contentsOf: ShellPaneReachTests.repo.appending(path: "apps/web/src/lib/hostWords.ts"), encoding: .utf8)
    // the sentence: the first quoted text after the constant's name
    let name = try #require(page.range(of: "export const MAC_APP_CONNECT ="))
    let sentence = try #require(page[name.upperBound...].split(separator: "'", omittingEmptySubsequences: false).dropFirst().first)
    #expect(sentence.contains(MacWords.connectThisMac) && sentence.contains(OnboardingCopy.menuSetUp))
    #expect(StatusMenuModel.showsConnect(setupNeeded: false, notConnected: true, fix: .signIn), "another button above does not hide it")
    #expect(!StatusMenuModel.showsConnect(setupNeeded: false, notConnected: true, fix: .connectMac), "never twice")
    #expect(!StatusMenuModel.showsConnect(setupNeeded: true, notConnected: true, fix: .setUp), "before setup: Set up Talos…")
  }
}
