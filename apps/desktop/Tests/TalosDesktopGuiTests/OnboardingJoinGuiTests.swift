import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

/// What the screen's command and the app around it were asked, kept by a scripted stand-in for `talos-app join`.
final class JoinCalls: @unchecked Sendable {
  private let lock = NSLock()
  private var _runs: [(host: String, replace: Bool)] = []
  private var _undos = 0
  private var _discards = 0
  private var answers: [JoinRun]
  private var _gate: (@Sendable () async -> Void)?
  init(_ answers: [JoinRun]) { self.answers = answers }
  var runs: [(host: String, replace: Bool)] { lock.withLock { _runs } }
  var undos: Int { lock.withLock { _undos } }
  var discards: Int { lock.withLock { _discards } }
  var gate: (@Sendable () async -> Void)? {
    get { lock.withLock { _gate } }
    set { lock.withLock { _gate = newValue } }
  }
  func next() -> JoinRun { lock.withLock { answers.isEmpty ? JoinRun(outcome: .unreadable, details: "none left") : answers.removeFirst() } }
  func ran(_ host: String, _ replace: Bool) { lock.withLock { _runs.append((host, replace)) } }
  func undid() { lock.withLock { _undos += 1 } }
  func discarded() { lock.withLock { _discards += 1 } }
}

@MainActor
final class JoinWorld {
  var hasServerAtLaunch = false
  var addressChanges = 0
  var restarts = 0
  var hostedMainRunning = false
  var scrubbed: [[String]] = []
  var copied: [String] = []
  var logs: [String] = []
  var env: String?
}

private let code = "AbCdEfGhIjKlMnOpQrSt_-"
private let link = "https://relay.example.com/join#c=" + code
private func ok(_ host: String = "relay.example.com") -> JoinRun { JoinRun(outcome: .joined(host: host, fp: "x"), details: "Join \(host)\nExit code 0") }

/// First setup's "Join a server": the phone step's third choice, the screen, and what each answer does to setup. The command is a scripted
/// stand-in (the real runner is proven against a fake `talos-app` in the integration tests); nothing here touches the network.
@Suite("Onboarding: join a server", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingJoinGuiTests {
  func home() -> String {
    (TestTemp.base as NSString).appendingPathComponent("talos-ob-join-" + UUID().uuidString.prefix(8))
  }

  func make(_ answers: [JoinRun], env: String? = nil, existingServer: Bool = true) -> (OnboardingCoordinator, JoinCalls, JoinWorld, Counts, String) {
    let calls = JoinCalls(answers)
    let w = JoinWorld()
    w.env = env
    w.hasServerAtLaunch = existingServer
    let c = Counts()
    let h = home()
    var d = OnboardingCoordinator.Deps(pairing: FakePairing())
    d.home = h
    d.provision = { _, _, _ in .ok }
    d.checkSignIn = { .init(claude: nil, env: [:], signedIn: true) }
    d.readFacts = { .fake() }
    d.startTalos = { needsServer in
      c.agentStarts += 1
      c.startNeedsServer.append(needsServer)
      return nil
    }
    d.macPairing = c.mac
    d.thisMacPinned = { true }
    d.hasRelay = { w.hasServerAtLaunch || w.addressChanges > 0 }
    d.restartAgent = { w.restarts += 1 }
    d.showTalos = { c.shown += 1 }
    d.requestHello = { c.hellos.append($0) }
    d.closeWindow = { c.closed += 1 }
    d.readyHold = 0.05
    d.join = JoinServerModel.Deps(
      join: { plan, replace in
        calls.ran(plan.host, replace)
        if let g = calls.gate { await g() }
        return calls.next()
      },
      undo: {
        calls.undid()
        return calls.next()
      },
      discard: {
        calls.discarded()
        return calls.next()
      },
      addressChanged: { w.addressChanges += 1 }, bridgeEnv: { w.env }, copy: { w.copied.append($0) }, log: { w.logs.append($0) },
      scrubPasteboard: { w.scrubbed.append($0) }, hostedMainRunning: { w.hostedMainRunning })
    let co = OnboardingCoordinator(deps: d)
    // The late-join cases exercise a Mac whose old server configuration was removed before Start.
    w.hasServerAtLaunch = false
    pressStartWhenLit(co)
    return (co, calls, w, c, h)
  }

  @Test func freshMacRequiresAnInviteChoiceBeforeStarting() async {
    let why = "This invite has expired."
    let (co, calls, w, c, h) = make([JoinRun(outcome: .refused(why: why), details: ""), ok()], existingServer: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .join })
    co.join.edit("not a link")
    co.join.send(.join)
    co.actions.joinDone()
    #expect(calls.runs.isEmpty && c.agentStarts == 0 && co.flow.step == .join)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(3) { co.join.screen.phase == .refused(why: why) })
    co.actions.joinDone()
    #expect(co.flow.step == .join && c.agentStarts == 0)
    co.join.send(.tryAgain)
    co.join.send(.join)
    #expect(await pumpUntil(3) { co.join.screen.phase == .joined(host: "relay.example.com") })
    co.actions.joinDone()
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    #expect(c.startNeedsServer == [true] && w.restarts == 0)
  }

  func atJoin(_ co: OnboardingCoordinator) async {
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    co.actions.chooseJoin()
  }

  @Test func theChoiceOpensTheEmptyScreenAndRunsNothing() async {
    let (co, calls, w, c, h) = make([ok()])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    #expect(co.flow.step == .join)
    #expect(co.join.screen.phase == .entering)
    #expect(co.join.screen.text == "")
    #expect(!co.join.screen.canJoin)
    #expect(calls.runs.isEmpty && w.addressChanges == 0 && c.agentStarts == 1)  // Talos started before the phone step, with no server
  }

  @Test func pastingShowsTheHostAndOnlyJoinRunsTheCommandThenStartTalosStartsTheAgent() async {
    let (co, calls, w, c, h) = make([ok()])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit("\u{201C}Relay.Example.COM/join#c=" + code + "\u{201D}.")
    #expect(co.join.screen.fieldLine == "Join relay.example.com?")
    #expect(calls.runs.isEmpty)  // asking is not joining
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .joined(host: "relay.example.com") })
    #expect(calls.runs.count == 1 && calls.runs[0].host == "relay.example.com" && !calls.runs[0].replace)
    #expect(w.addressChanges == 1)  // the window follows what the command saved, once
    #expect(w.scrubbed == [[code]])  // the pasteboard is cleaned of the invite after a join
    #expect(c.agentStarts == 1 && w.restarts == 0 && co.flow.step == .join)  // joined; nothing restarts until the owner says
    co.actions.joinDone()
    // the agent that started with no server restarts onto this one, and setup goes on as for a Mac that had a server: Starting Talos
    // waits for the connection, then the phone choice (this Mac's chat window was already signed in here)
    #expect(w.restarts == 1)
    #expect(await pumpUntil(5) { co.flow.step == .phone })
    #expect(c.agentStarts == 2 && c.startNeedsServer == [false, true])
    #expect(c.shown == 0 && c.closed == 0, "setup is not over: the phone step is still to come")
    co.actions.chooseThisMacOnly()
    #expect(co.flow.step == .hello && c.shown == 1 && c.hellos == [false])
  }

  @Test func joiningTheFirstRelayLeavesHostedMainRunning() async {
    let (co, _, world, counts, h) = make([ok()])
    defer { try? FileManager.default.removeItem(atPath: h) }
    world.hostedMainRunning = true
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .joined(host: "relay.example.com") })
    co.actions.joinDone()
    #expect(await pumpUntil(5) { co.flow.step == .phone })
    #expect(world.restarts == 0)
    #expect(counts.startNeedsServer == [false, true])
  }

  @Test func aRefusalShowsItsSentenceAndChangesNothingInTheApp() async {
    let why = "This invite has expired. Ask the person who sent it for a new one."
    let (co, calls, w, c, h) = make([JoinRun(outcome: .refused(why: why), details: "Join relay.example.com\nExit code 1")])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .refused(why: why) })
    #expect(w.addressChanges == 0 && c.agentStarts == 1 && co.flow.step == .join)
    #expect(w.scrubbed.isEmpty)  // nothing was joined: the pasteboard is left alone
    #expect(calls.runs.count == 1)
    co.join.send(.tryAgain)
    #expect(co.join.screen.phase == .entering)
    #expect(co.join.screen.canJoin)  // the same link, still there to fix
  }

  @Test func aTimeoutAndGarbageEachSayOneSentenceAndCopyDetailsHoldsNoCode() async {
    for (outcome, line) in [(JoinOutcome.timedOut, JoinCopy.timedOut), (.unreadable, JoinCopy.unreadable)] {
      let details = JoinRedact.text("Join relay.example.com\nExit code 1\nOutput:\nbad \(code)\nhttps://relay.example.com/join#c=\(code)", secrets: [code])
      let (co, _, w, c, h) = make([JoinRun(outcome: outcome, details: details)])
      defer { try? FileManager.default.removeItem(atPath: h) }
      await atJoin(co)
      co.join.edit(link)
      co.join.send(.join)
      #expect(await pumpUntil(5) { if case .trouble = co.join.screen.phase { return true } else { return false } })
      if case .trouble(let t) = co.join.screen.phase { #expect(JoinCopy.trouble(t) == line) }
      co.join.copyDetails()
      #expect(w.copied.count == 1 && co.join.copied)
      #expect(!w.copied[0].contains(code), "Copy details must never hold the code")
      #expect(w.copied[0].contains("relay.example.com"))
      #expect(w.addressChanges == 0 && c.agentStarts == 1)
    }
  }

  @Test func switchingAsksFirstAndOnlyAYesRunsAgainWithReplace() async {
    let why = "This Mac is already connected to a.example.com. Switching it to relay.example.com disconnects it from there."
    let (co, calls, w, _, h) = make([
      JoinRun(outcome: .needsReplace(currentHost: "a.example.com", why: why), details: ""), ok(),
    ])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .askReplace(why: why, currentHost: "a.example.com") })
    #expect(calls.runs.map(\.replace) == [false] && w.addressChanges == 0)  // nothing changed while asking
    co.join.send(.replaceYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .joined(host: "relay.example.com") })
    #expect(calls.runs.map(\.replace) == [false, true])
    #expect(w.addressChanges == 1)
  }

  @Test func goingBackAsksFirstAndOnlyItsYesRunsTheCommand() async {
    let (co, calls, w, _, h) = make([ok("a.example.com")], env: "TALOS_APP_RELAY_URL=https://b.example.com\nTALOS_APP_RELAY_URL_PREV=https://a.example.com\n")
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    #expect(co.join.undoHost == "a.example.com" && co.join.currentHost == "b.example.com")
    co.join.askUndo()
    #expect(co.join.screen.phase == .askUndo(to: "a.example.com", from: "b.example.com"))
    #expect(calls.undos == 0, "one click must not switch servers")
    co.join.send(.undoNo)
    #expect(co.join.screen.phase == .entering && calls.undos == 0)
    co.join.askUndo()
    co.join.send(.undoYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .undone(host: "a.example.com") })
    #expect(calls.undos == 1 && calls.runs.isEmpty)
    #expect(w.addressChanges == 1)  // the window follows the earlier server
    w.env = "TALOS_APP_RELAY_URL=https://a.example.com\nTALOS_APP_RELAY_URL_PREV=-\n"  // the command removed the notes
    co.join.reset()
    #expect(!co.join.undoOffered)
  }

  @Test func closeAfterGoingBackLeavesTheJoinScreenInSetup() async {
    let (co, _, _, _, h) = make([ok("a.example.com")], env: "TALOS_APP_RELAY_URL_PREV=https://a.example.com\n")
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.askUndo()
    co.join.send(.undoYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .undone(host: "a.example.com") })
    let close = JoinStepScreen.close(co.actions)  // what the Close button on that screen is given
    #expect(close != nil, "Close must do something in setup")
    close?()
    #expect(co.flow.step == .phone)
  }

  @Test func noUndoWithoutAnEarlierServer() async {
    for env in [nil, "TALOS_APP_RELAY_URL=https://b.example.com\n", "TALOS_APP_RELAY_URL_PREV=-\n"] {
      let (co, _, _, _, h) = make([], env: env)
      defer { try? FileManager.default.removeItem(atPath: h) }
      await atJoin(co)
      #expect(!co.join.undoOffered, Comment(rawValue: env ?? "no file"))
    }
  }

  @Test func backIsRefusedWhileTheCommandRunsAndForgetsTheFieldAfterwards() async {
    let (co, calls, _, _, h) = make([ok()])
    defer { try? FileManager.default.removeItem(atPath: h) }
    let hold = Hold()
    calls.gate = { await hold.wait() }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(3) { calls.runs.count == 1 })
    co.actions.joinBack()
    #expect(co.flow.step == .join && co.join.screen.busy)  // a join under way is not left behind a button
    hold.open()
    #expect(await pumpUntil(5) { co.join.screen.phase == .joined(host: "relay.example.com") })
    co.join.reset()
    co.actions.joinBack()
    #expect(co.flow.step == .phone)
    co.actions.chooseJoin()
    #expect(co.join.screen.text == "")
  }

  @Test func theLogNeverHoldsTheCode() async {
    let (co, _, w, _, h) = make([ok()])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .joined(host: "relay.example.com") })
    #expect(w.logs.count >= 2)
    #expect(w.logs.allSatisfy { !$0.contains(code) })
    #expect(w.logs.first == "join: started relay.example.com")
  }

  static let discardWhy = "A change to this Mac's server didn't finish and can't be finished on its own. Open Talos to clear it."

  @Test func anUnfinishedChangeAsksFirstThenClearsThenJoinsAgainOnTheSameInvite() async {
    let (co, calls, w, _, h) = make([
      JoinRun(outcome: .needsDiscard(why: Self.discardWhy), details: ""), JoinRun(outcome: .needsDiscard(why: Self.discardWhy), details: ""),
      ok("old.example.com"), ok(),
    ])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .askDiscard(why: Self.discardWhy) })
    #expect(calls.discards == 0, "asking clears nothing")
    co.join.send(.notNow)
    #expect(co.join.screen.phase == .entering && calls.discards == 0)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .askDiscard(why: Self.discardWhy) })
    co.join.send(.discardYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .joined(host: "relay.example.com") })
    #expect(calls.discards == 1)
    #expect(calls.runs.map(\.replace) == [false, false, false] && calls.runs.map(\.host) == Array(repeating: "relay.example.com", count: 3))
    #expect(w.addressChanges == 1)
  }

  @Test func theClearingCanAskForTheUndoWhichThenRuns() async {
    let undoWhy = "This Mac's key and its server don't match. Undo the last server change."
    let (co, calls, w, _, h) = make([
      JoinRun(outcome: .needsDiscard(why: Self.discardWhy), details: ""), JoinRun(outcome: .needsUndo(why: undoWhy), details: ""), ok("a.example.com"),
    ])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .askDiscard(why: Self.discardWhy) })
    co.join.send(.discardYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .needUndo(why: undoWhy) })
    #expect(calls.undos == 0)
    co.join.send(.undoNeeded)
    #expect(await pumpUntil(5) { co.join.screen.phase == .undone(host: "a.example.com") })
    #expect(calls.undos == 1 && w.addressChanges == 1)
  }

  @Test func theClearingCanAskForANewInviteWhichOpensAnEmptyField() async {
    let why = "This Mac's key belongs to a.example.com but it points at b.example.com. Join again with an invite from the server you want."
    let (co, _, w, _, h) = make([JoinRun(outcome: .needsDiscard(why: Self.discardWhy), details: ""), JoinRun(outcome: .needsRejoin(why: why), details: "")])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .askDiscard(why: Self.discardWhy) })
    co.join.send(.discardYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .needRejoin(why: why) })
    co.join.send(.rejoin)
    #expect(co.join.screen.phase == .entering && co.join.screen.text == "" && !co.join.screen.canJoin)
    #expect(w.addressChanges == 0)
  }

  @Test func aPlainRefusalOfTheClearingAndAnUnknownNeedEachShowASentence() async {
    let no = "This Mac can't reach its current server with its current key, so the unfinished change was left as it is."
    let (co, _, _, _, h) = make([
      JoinRun(outcome: .needsDiscard(why: Self.discardWhy), details: ""), JoinRun(outcome: .refused(why: no), details: ""),
      JoinRun(outcome: .unknownNeed(why: "A newer command says no."), details: ""),
    ])
    defer { try? FileManager.default.removeItem(atPath: h) }
    await atJoin(co)
    co.join.edit(link)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .askDiscard(why: Self.discardWhy) })
    co.join.send(.discardYes)
    #expect(await pumpUntil(5) { co.join.screen.phase == .refused(why: no) })
    co.join.send(.tryAgain)
    co.join.send(.join)
    #expect(await pumpUntil(5) { co.join.screen.phase == .stuck(why: "A newer command says no.") })
    // Close on that screen leaves the join screen in setup
    co.actions.joinBack()
    #expect(co.flow.step == .phone)
  }

  /// Three cards share the phone step's width. Each card's words (title and body, at the width the card gives them) must fit inside the
  /// card's own height, and the cards with the rest of the window must fit inside the window.
  @Test func eachPhoneCardsWordsFitInsideItsFrame() {
    let h = PhoneChoiceLayout.cardHeight
    #expect(PhoneChoiceLayout.cards.count == 3)
    for c in PhoneChoiceLayout.cards {
      let need = PhoneChoiceLayout.needed(title: c.title, detail: c.detail)
      #expect(need <= h, Comment(rawValue: "\(c.title) needs \(need) pt of a \(h) pt card"))
    }
    // the window's title strip, the progress bar, the heading and the footer take about this much
    #expect(h + 300 <= OB.height, Comment(rawValue: "cards of \(h) pt do not fit a \(OB.height) pt window"))
  }

  @Test func theJoinScreenAndThePhoneStepLayOut() async {
    let (co, _, _, _, h) = make([])
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    func host() -> NSHostingView<AnyView> {
      let v = NSHostingView(rootView: AnyView(OnboardingRootView(flow: co.flow, extras: co.extras, actions: co.actions, join: co.join)))
      v.frame = NSRect(x: 0, y: 0, width: OB.width, height: OB.height)
      v.layoutSubtreeIfNeeded()
      return v
    }
    _ = host()
    co.actions.chooseJoin()
    _ = host()
  }
}

/// A gate a test opens when it is ready.
final class Hold: @unchecked Sendable {
  private let lock = NSLock()
  private var opened = false
  func open() { lock.withLock { opened = true } }
  func wait() async {
    while !lock.withLock({ opened }) { try? await Task.sleep(nanoseconds: 10_000_000) }
  }
}
