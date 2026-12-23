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

  @Test func moreThanOneThingIsCounted() {
    #expect(StatusMenuModel.status(Self.facts { $0.badge = 3 }).line == "3 things are waiting for you")
  }

  /// A question at this Mac can be why the phone is cut off: the line says the phone, the button still leads to the question.
  @Test func aCutPhoneWithAQuestionKeepsAWayToIt() {
    let s = StatusMenuModel.status(Self.facts { $0.phoneCut = true; $0.needsYouHere = true })
    #expect(s.line == "Your phone can't reach your agent" && s.fix == .seeAgent)
  }

  /// No button that ends something is in the menu: those stay in Settings, beside the words that say what they end.
  @Test func noFixButtonEndsAnything() {
    for fix in StatusMenuModel.Fix.allCases {
      let title = StatusMenuModel.title(fix)
      for word in ["Reset", "Stop", "Start anyway", "Disconnect", "Sign out", "Quit", "new conversation"] {
        #expect(!title.contains(word), "\(title)")
      }
    }
  }

  /// #quit: the words follow what runs, not what is saved.
  @Test func theQuitItemSaysWhatItDoes() {
    #expect(StatusMenuModel.quitTitle(keepsAgent: true) == "Quit Talos")
    #expect(StatusMenuModel.quitTitle(keepsAgent: false) == "Quit Talos and my agent")
  }

  /// The page's Settings only when the page can help; the Mac window in every other state.
  @Test func settingsOpensThePageOnlyWhenItCanHelp() {
    let rows: [(Bool, PageState, SettingsDoor)] = [
      (true, .signedIn, .page), (true, .signedOut, .window), (true, .unreachable, .window), (true, .loading, .window),
      (false, .signedIn, .window), (false, .signedOut, .window), (false, .unreachable, .window), (false, .loading, .window),
    ]
    for (relay, page, door) in rows {
      #expect(SettingsDoor.choose(hasRelay: relay, page: page) == door, "relay \(relay), page \(page)")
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

  /// An expired token the helper never says: the item stands anyway on the SDK, and only there without a known need.
  @Test func signInStandsInTheMenuOnTheSdk() {
    #expect(StatusMenuModel.showsSignIn(onSdk: true, signedOut: false, fix: nil))
    #expect(!StatusMenuModel.showsSignIn(onSdk: false, signedOut: false, fix: nil))
    #expect(StatusMenuModel.showsSignIn(onSdk: false, signedOut: true, fix: nil))
    #expect(!StatusMenuModel.showsSignIn(onSdk: true, signedOut: true, fix: .signIn))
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

  @Test func aLaunchClaimFromANewProcessIsNotBack() {
    let claim = Data(#"{"pid":8,"at":1000}"#.utf8)
    let up = Data(#"{"pid":8,"at":1000,"epoch":"e"}"#.utf8)
    #expect(!SupervisorNotice.newProcessUp(claim, before: 7, nowMs: 1000) { _ in true })
    #expect(SupervisorNotice.newProcessUp(up, before: 7, nowMs: 1000) { _ in true })
    #expect(!SupervisorNotice.newProcessUp(up, before: 8, nowMs: 1000) { _ in true })
  }

  @Test func theCardCanAlwaysEndTheAgent() {
    // where its plain Stop cannot: a host that keeps the agent, or the helper running it
    for keeps in [true, false] {
      for onSdk in [true, false] {
        let plainStopWorks = !keeps && !onSdk
        #expect(plainStopWorks || StatusMenuModel.offersQuitAndStop(keepsAgent: keeps, onSdk: onSdk), "keeps \(keeps), sdk \(onSdk)")
      }
    }
    #expect(StatusMenuModel.offersQuitAndStop(keepsAgent: true, onSdk: false))
  }

  @Test func newsAlreadyDoneIsNothingToLookAt() {
    for text in [
      "", SupervisorNotice.restarted, SupervisorNotice.restartedOnRequest, SupervisorNotice.ignoredTooSoon,
      SupervisorNotice.restoreNothingToChange + ". Restarted the agent.", SupervisorNotice.needsYou + ": x",
    ] {
      #expect(!SupervisorNotice.needsALook(text), Comment(rawValue: text))
    }
    #expect(SupervisorNotice.needsALook(SupervisorNotice.restoreFailed))
  }

  @Test func aNoticeAboutAnAgentThatDidNotComeEndsWhenItIsThere() {
    for text in [SupervisorNotice.sdkRestartNothing, SupervisorNotice.sdkStartNotSent] {
      #expect(!SupervisorNotice.isStale(text, phase: .stopped, needsYou: false), Comment(rawValue: text))
      #expect(SupervisorNotice.isStale(text, phase: .stopped, needsYou: false, agentBack: true), Comment(rawValue: text))
    }
    // the old process still running is not the agent coming back
    let notBack = SupervisorNotice.sdkRestartNotBack
    #expect(!SupervisorNotice.isStale(notBack, phase: .stopped, needsYou: false, agentBack: true))
    #expect(SupervisorNotice.isStale(notBack, phase: .stopped, needsYou: false, newProcessUp: true))
    // a restart that could not be asked for leaves the old one running: only Dismiss ends it
    #expect(!SupervisorNotice.isStale(SupervisorNotice.sdkRestartFailed, phase: .stopped, needsYou: false, agentBack: true, newProcessUp: true))
  }

  @Test func onlyAnotherPidIsANewProcess() {
    #expect(SupervisorNotice.isNewProcess(8, before: 7))
    #expect(!SupervisorNotice.isNewProcess(7, before: 7))
    #expect(!SupervisorNotice.isNewProcess(nil, before: 7))
    #expect(!SupervisorNotice.isNewProcess(8, before: nil))
  }

  @Test func theThreadNoticeIsNotPutAwayWhileOneWaits() {
    var t = ThreadNotices()
    t.set(.failed(code: "start_failed"), thread: "a")
    t.set(.failed(code: "crash_loop"), thread: "b")
    t.set(.waiting, thread: "c")
    #expect(!t.canDismiss(waiting: ["c": "question"], failed: ["a", "b"]))
    // nothing waits: only the shown (newest) failed thread goes
    #expect(t.canDismiss(waiting: [:], failed: ["a", "b"]))
    t.dismissShown(waiting: [:], failed: ["a", "b"])
    let left = t.line(waiting: [:], failed: ["a", "b"], names: ["a": "Alpha", "b": "Beta"])
    #expect(left.contains("Alpha") && !left.contains("Beta") && !left.contains("more"), Comment(rawValue: left))
  }

  @Test func whatStandsHasNoDismiss() {
    #expect(!StatusMenuModel.canDismiss(""))
    #expect(!StatusMenuModel.canDismiss(SupervisorNotice.configUnreadable))
    #expect(!StatusMenuModel.canDismiss(SupervisorNotice.needsYou + ": x"))
    #expect(!StatusMenuModel.canDismiss(WorkersFileRead.fileNoticeText))
    #expect(!StatusMenuModel.canDismiss(WorkersFileRead.entriesNotice(threads: ["a"], others: 0)))
    #expect(StatusMenuModel.canDismiss(SupervisorNotice.restoreFailed))
  }
}
