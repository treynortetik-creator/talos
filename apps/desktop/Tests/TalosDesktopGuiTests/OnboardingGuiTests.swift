import AppKit
import Combine
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

/// A pairing that records what the coordinator asked of it. `approveResult` false is the real one's refusal of a click that is not the
/// owner's hand; the real refusals are proven against the real controller below (`LivePhonePairingGuiTests`).
@MainActor
final class FakePairing: PhonePairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  var starts = 0
  var declines = 0
  var cancels = 0
  var approveCalls = 0
  var approveResult = true
  func start() { starts += 1 }
  func approve(event: NSEvent?, button: NSButton) -> Bool {
    approveCalls += 1
    return approveResult
  }
  func decline() { declines += 1 }
  func cancel() { cancels += 1 }
}

/// This Mac's own chat window sign-in, as the coordinator asks for it. A test answers by hand (`onEvent?(.macPaired)`).
@MainActor
final class FakeMacPairing: MacPairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  var starts = 0
  var cancels = 0
  func start() { starts += 1 }
  func cancel() { cancels += 1 }
}

/// Apple's installer helper as the system's running-app list would answer: "running" only from the moment a test says so, and it
/// records every raise. It refuses (false) to activate an app that is not running, as the real list does.
final class FakeApps: AppActivating, @unchecked Sendable {
  private let lock = NSLock()
  private var _running = false
  private var _activations = 0
  private var _asked: [String] = []
  private var _looks = 0
  var running: Bool {
    get { lock.withLock { _running } }
    set { lock.withLock { _running = newValue } }
  }
  var activations: Int { lock.withLock { _activations } }
  var asked: [String] { lock.withLock { _asked } }
  /// How many times the helper was looked for (a look per try, running or not).
  var looks: Int { lock.withLock { _looks } }
  func isRunning(bundleID: String) -> Bool {
    lock.withLock {
      _looks += 1
      return _running && bundleID == AppleInstallerFront.bundleID
    }
  }
  func yieldActivation(toBundleID: String) {}
  func activate(bundleID: String) -> Bool {
    lock.withLock {
      _asked.append(bundleID)
      guard _running, bundleID == AppleInstallerFront.bundleID else { return false }
      _activations += 1
      return true
    }
  }
  /// Apple's helper is frontmost once it has been raised (what the real system would say after a raise that worked).
  /// A raise that works is not enough when Talos's own window keeps the front: `stayBehind` keeps the helper from ever being frontmost.
  var stayBehind: Bool {
    get { lock.withLock { _stayBehind } }
    set { lock.withLock { _stayBehind = newValue } }
  }
  private var _stayBehind = false
  var frontmostBundleId: String? { lock.withLock { _activations > 0 && !_stayBehind ? AppleInstallerFront.bundleID : nil } }
}

@MainActor
final class Counts {
  var reinstalls = 0
  var setAsides = 0
  /// What the faked old-relay plan would move now (a test changes it between the screen and the press).
  var oldRelayFiles: [String] = []
  var provisions = 0
  var permissionChoices: [PermissionMode] = []
  var agentStarts = 0
  var startNeedsServer: [Bool] = []
  /// What the next starts answer: each is a reason the start failed; empty means the start works.
  var startReasons: [String] = []
  /// Held start: the start does not answer until this is set.
  var startHeld = false
  /// The helper's refusal of the start was a sign-in one (`needsYou` dialog login); the account then also reads signed out (#1432).
  var startNeedsSignIn = false
  /// #1393: the background helper's last problem, and how many times "Fix it and start" asked the install again.
  /// The replace does not answer until this is cleared.
  var replaceHeld = false
  var replaces = 0
  var copied: [(String?, String)] = []
  let mac = FakeMacPairing()
  /// The order things happened in, for "before" claims.
  var log: [String] = []
  var shown = 0
  var relayForgotten = 0
  var closed = 0
  var markerDuringProvision: [Bool] = []
  var ignoredSpace: [Bool] = []
  var hellos: [Bool] = []
  /// What `talos-app ready --json` answers (nil: it could not be read).
  var facts: ReadyFacts?
  var factReads = 0
  var installs = 0
  var installOk = true
  /// Held install: the command does not end until this is cleared.
  var installHeld = false
  var bag: [AnyCancellable] = []
}

/// The owner pressing Start the moment it lights.
@MainActor private var pressers: [AnyCancellable] = []
@MainActor func pressStartWhenLit(_ co: OnboardingCoordinator) {
  pressers.append(
    co.$flow.sink { f in
      guard f.startEnabled else { return }
      Task { @MainActor in if co.flow.startEnabled { co.actions.startTalos() } }
    })
}

extension ReadyFacts {
  static func fake(found: Bool = true, tooOld: Bool? = false, install: String? = nil, signedIn: Bool? = true, problem: String? = nil) -> ReadyFacts {
    ReadyFacts(
      claude: .init(found: found, version: found ? "2.2.0" : nil, tooOld: tooOld, installPhase: install),
      account: .init(signedIn: signedIn, planLabel: nil, problem: problem))
  }
}

private final class DropCount: @unchecked Sendable { var n = 0 }

/// The coordinator on scratch deps: nothing here starts claude, opens a browser or touches the network.
@Suite("Onboarding coordinator", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingCoordinatorGuiTests {
  func home() -> String {
    (TestTemp.base as NSString).appendingPathComponent("talos-ob-home-" + UUID().uuidString.prefix(8))
  }

  func make(
    provisions: [ProvisionOutcome], signedIn: Bool? = true, online: @escaping () -> Bool = { true }, signIn: ClaudeSignInCoordinator = .init(),
    claude: String? = nil, tools: [OnboardingCoordinator.ToolsSignal] = [], toolsInstalling: @escaping () -> Bool = { false },
    gate: (@MainActor () async -> Void)? = nil, relay: Bool = true, oldRelay: Bool = false, oldRelayFresh: Bool = true, oldRelayMoves: Bool = true,
    moveOutcome: OldRelayLeftovers.Outcome = .moved(folder: "/home/alex/.config/talos/app/app-old-2026-12-13"), wire: ((inout OnboardingCoordinator.Deps) -> Void)? = nil, hOverride: String? = nil, apps: FakeApps = FakeApps(), macPinned: Bool = true,
    autoStart: Bool = true, sdk: Bool = false, pollLimit: TimeInterval = 1, settledPoll: TimeInterval = 0.25, readFailLimit: TimeInterval = 120, factsOverride: (@MainActor () -> ReadyFacts?)? = nil
  ) -> (OnboardingCoordinator, FakePairing, Counts, String) {
    let c = Counts()
    let h = hOverride ?? home()
    let pairing = FakePairing()
    var d = OnboardingCoordinator.Deps(pairing: pairing)
    d.home = h
    d.choosePermissionMode = { c.permissionChoices.append($0) }
    var queue = provisions
    d.provision = { progress, toolsSignal, ignoreSpace in
      c.provisions += 1
      c.ignoredSpace.append(ignoreSpace)
      c.markerDuringProvision.append(OnboardingMarker.isPending(home: h))
      // the live run reports no progress before it stops for want of space (OnboardingLive.provision checks first)
      if case .needSpace? = queue.first {} else { progress(40) }
      for t in tools where c.provisions == 1 { toolsSignal(t) }
      if let gate { await gate() }
      if !tools.isEmpty { toolsSignal(.done) }
      return queue.isEmpty ? .ok : queue.removeFirst()
    }
    d.isOnline = { online() }
    d.checkSignIn = { .init(claude: claude, env: ProcessInfo.processInfo.environment, signedIn: signedIn) }
    d.signIn = signIn
    c.facts = .fake(signedIn: signedIn == true)
    d.readFacts = {
      await MainActor.run {
        c.factReads += 1
        return factsOverride?() ?? c.facts
      }
    }
    d.installClaude = {
      await MainActor.run { c.installs += 1 }
      while await MainActor.run(body: { c.installHeld }) { try? await Task.sleep(nanoseconds: 10_000_000) }
      return await MainActor.run { c.installOk }
    }
    d.isSdkRuntime = { sdk }
    d.readinessPoll = 0.05
    d.settledPoll = settledPoll
    d.readFailLimit = readFailLimit
    d.signInPollLimit = pollLimit
    d.startTalos = { needsServer in
      c.agentStarts += 1
      c.startNeedsServer.append(needsServer)
      c.log.append("start")
      if c.startNeedsSignIn { c.facts = .fake(signedIn: false) }
      while c.startHeld { try? await Task.sleep(nanoseconds: 10_000_000) }
      return c.startReasons.isEmpty ? nil : c.startReasons.removeFirst()
    }
    d.startNeedsSignIn = { c.startNeedsSignIn }
    d.replaceHelper = {
      c.replaces += 1
      while c.replaceHeld { try? await Task.sleep(nanoseconds: 10_000_000) }
      c.log.append("replace")
    }
    d.macPairing = c.mac
    d.thisMacPinned = { macPinned }
    d.copyDetails = { c.copied.append(($0, $1)) }
    d.forgetWindowRelay = { c.relayForgotten += 1 }
    d.showTalos = {
      c.shown += 1
      c.log.append("show")
    }
    // an earlier install's relay (#1362): found until the owner presses "Continue without an invite" and the files move
    var oldRelayThere = oldRelay
    d.hasRelay = { relay || oldRelayThere }
    d.freshSetup = { oldRelay && oldRelayFresh }
    c.oldRelayFiles = [h + "/talos-home/bridge.env"]
    func planNow() -> OldRelayLeftovers.Plan? {
      oldRelayThere && oldRelayMoves && !c.oldRelayFiles.isEmpty
        ? OldRelayLeftovers.Plan(files: c.oldRelayFiles, folder: h + "/talos-home/app-old-2026-12-13") : nil
    }
    d.oldRelayPlan = { planNow() }
    d.setAsideOldRelay = { shown in
      c.setAsides += 1
      guard planNow() == shown else { return .changed }  // the real one (OldRelayLeftovers.setAside) refuses the same way
      guard planNow() != nil else { return .nothing }
      if case .moved = moveOutcome { oldRelayThere = false }
      return moveOutcome
    }
    d.requestHello = { c.hellos.append($0) }
    d.closeWindow = { c.closed += 1 }
    d.offlinePoll = 0.05
    d.toolsPoll = 0.05
    d.toolsInstalling = toolsInstalling
    d.appleApps = apps
    d.askAppleAgain = { c.reinstalls += 1 }
    d.readyHold = 0.15
    d.frontInterval = 0.02
    wire?(&d)
    let co = OnboardingCoordinator(deps: d)
    // the owner pressing Start the moment it lights, so the older tests keep reading as before; `autoStart: false` is the real screen
    if autoStart { pressStartWhenLit(co) }
    return (co, pairing, c, h)
  }

  @Test("closing the real setup window is remembered and a quit is not")
  func closingTheSetupWindowIsRememberedAndAQuitIsNot() async throws {
    let h = home()
    #expect(OnboardingMarker.set(home: h))
    var closes = 0
    let watch = SetupWindowWatch(home: h, finished: { false }, needed: { true }, closed: { closes += 1 }, reopened: {})
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 240, height: 160), styleMask: [.titled, .closable], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    w.contentView = NSHostingView(rootView: Color.clear.background(watch))
    defer {
      OnboardingShared.appQuitting = false
      w.orderOut(nil)
    }
    func watched(_ view: NSView) -> Bool { view is SetupWindowWatch.Watcher || view.subviews.contains(where: watched) }
    w.makeKeyAndOrderFront(nil)
    #expect(await pumpUntil(3) { w.contentView.map(watched) == true })

    OnboardingShared.appQuitting = true
    w.performClose(nil)
    #expect(await pumpUntil(3) { closes == 1 })
    #expect(!OnboardingDismissal.isSet(home: h), "a quit is not the owner closing setup")

    OnboardingShared.quitAnswered(goesAhead: false)  // the quit was called off
    w.makeKeyAndOrderFront(nil)
    #expect(await pumpUntil(3) { w.isVisible })
    w.performClose(nil)
    #expect(await pumpUntil(3) { closes == 2 && OnboardingDismissal.isSet(home: h) })

    w.makeKeyAndOrderFront(nil)
    #expect(await pumpUntil(3) { !OnboardingDismissal.isSet(home: h) }, "seen again is opened again")
  }

  @Test func alreadySignedInGoesWelcomeToPhoneToDoneAndStartsTheAgentOnce() async throws {
    let (co, pairing, c, h) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.actions.getStarted(.ask)
    #expect(c.permissionChoices == [.ask])
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    #expect(c.markerDuringProvision == [true])  // a quit while it runs reopens setup
    co.actions.chooseThisMacOnly()
    co.actions.keepAwake(false)
    #expect(co.flow.step == .hello)
    #expect(c.agentStarts == 1)
    #expect(c.shown == 1)
    #expect(c.closed == 1)
    #expect(pairing.starts == 0)  // "just this Mac" pairs nothing
    #expect(!OnboardingMarker.isPending(home: h))  // setup is over
    co.send(.getStarted)
    co.actions.chooseThisMacOnly()
    #expect(c.agentStarts == 1)  // never a second start
  }

  @Test func offlineShowsTheScreenAndTryAgainRunsTheDownloadAgain() async throws {
    var online = false
    let (co, _, c, h) = make(provisions: [.failed(message: "x", onTools: false), .ok], signedIn: true, online: { online })
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { if case .offline = co.flow.download { return true } else { return false } })
    #expect(c.provisions == 1)
    online = true  // the one button, pressed before the automatic check noticed
    co.actions.tryAgain()
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    #expect(c.provisions == 2)
    #expect(co.flow.download == .done)
  }

  /// Short of room: the Apple step says so and Apple's installer is not asked (no tools signal at all) until Try again finds room.
  @Test func notEnoughSpaceHoldsBackAppleAndTryAgainChecksAgain() async throws {
    let (co, _, c, h) = make(provisions: [.needSpace(have: 19_160_000_000), .needSpace(have: 19_160_000_000), .ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    var opened: [URL] = []
    co.setOpenURL { opened.append($0) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.tools == .needSpace(have: 19_160_000_000) })
    #expect(co.flow.step == .appleTools)
    #expect(c.provisions == 1 && c.reinstalls == 0)
    co.actions.recheckSpace()  // still short: the same screen, a second look
    #expect(await pumpUntil(3) { c.provisions == 2 })
    #expect(co.flow.tools == .needSpace(have: 19_160_000_000))
    co.actions.openStorage()
    #expect(opened.map(\.absoluteString) == ["x-apple.systempreferences:com.apple.settings.Storage"])
    #expect(c.ignoredSpace == [false, false])  // Try again keeps the check
    co.actions.recheckSpace()  // room now: the run goes on
    #expect(await pumpUntil(5) { co.flow.step == .phone })
    #expect(c.provisions == 3)
  }

  @Test func appleToolsAskThenInstallThenTheDownloadCarriesOn() async throws {
    var installing = false
    var release = false
    let (co, _, _, h) = make(
      provisions: [.ok], signedIn: true, tools: [.asking], toolsInstalling: { installing },
      gate: { while !release { try? await Task.sleep(nanoseconds: 20_000_000) } })
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .appleTools })
    #expect(co.flow.tools == .asking)
    #expect(co.flow.stepNumber == 1)
    installing = true  // macOS began installing
    #expect(await pumpUntil(3) { co.flow.tools == .installing(pct: nil) })
    release = true  // Apple's install finished: the stub reports it done
    #expect(await pumpUntil(5) { co.flow.step == .phone })  // carried on by itself, nothing pressed
  }

  @Test func signedOutAsksForSignInAndAMissingClaudeSaysSoPlainly() async throws {
    let (co, _, _, h) = make(provisions: [.ok], signedIn: false, claude: nil)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .readiness })
    co.actions.signIn()
    #expect(await pumpUntil(3) { if case .failed = co.flow.signIn { return true } else { return false } })
    guard case .failed(let m) = co.flow.signIn else { return }
    #expect(m == OnboardingCopy.signInCouldNot)
    #expect(co.flow.step == .readiness)  // never moves on without Claude signed in
    #expect(OnboardingCopy.forbiddenWords(in: m).isEmpty)
  }

  @Test func signInRunsOnARealClaudeAndTheStepNoticesByItself() async throws {
    let dir = home()
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    writeScript(dir + "/claude", """
      #!/bin/bash
      if [ "$1" = auth ] && [ "$2" = status ]; then
        if [ -f '\(dir)/in' ]; then echo '{"loggedIn": true}'; exit 0; fi
        echo '{"loggedIn": false}'; exit 1
      fi
      if [ "$1" = auth ] && [ "$2" = login ]; then
        echo 'Open https://claude.ai/oauth/authorize?x=1 to sign in'
        sleep 0.4; touch '\(dir)/in'; sleep 5; exit 0
      fi
      exit 0
      """)
    let (co, _, _, h) = make(
      provisions: [.ok], signedIn: false, claude: dir + "/claude",
      factsOverride: { .fake(signedIn: FileManager.default.fileExists(atPath: dir + "/in")) })
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .readiness })
    co.actions.signIn()
    #expect(co.flow.signIn == .waiting)
    #expect(await pumpUntil(20) { co.flow.step == .phone })
    #expect(co.flow.claude == .ready)
  }

  @Test func theyDontMatchDeclinesOnceMakesANewCodeAndConnectsNothing() async throws {
    let (co, pairing, c, h) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    co.actions.choosePhone()
    #expect(pairing.starts == 1)
    pairing.onEvent?(.pairLink("https://r.example/enroll#abc"))
    pairing.onEvent?(.pairWords(["amber", "falcon", "river", "stone"]))
    co.actions.wordsDontMatch()
    #expect(pairing.declines == 1)
    #expect(pairing.starts == 2)  // a new code
    #expect(pairing.approveCalls == 0)  // nothing was confirmed
    #expect(co.flow.step == .pair)
    #expect(co.flow.pair == .starting)
    #expect(!co.flow.phoneConnected)
    #expect(c.agentStarts == 1, "Talos was started before the phone was offered")
    #expect(!co.performed.contains(.confirmWords))
    pairing.onEvent?(.pairConnected)  // a late connected from the cancelled run
    #expect(co.flow.step == .pair)
    #expect(!co.flow.phoneConnected)
  }

  @Test func aRefusedClickChangesNothing() async throws {
    let (co, pairing, c, h) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    co.actions.choosePhone()
    pairing.onEvent?(.pairLink("https://r.example/enroll#abc"))
    pairing.onEvent?(.pairWords(["amber", "falcon", "river", "stone"]))
    pairing.approveResult = false  // not the owner's hand
    co.wordsMatch(event: nil, button: NSButton())
    #expect(pairing.approveCalls == 1)
    if case .confirm = co.flow.pair {} else { Issue.record("a refused click must leave the words up") }
    #expect(!co.performed.contains(.confirmWords))
    #expect(c.agentStarts == 1)
    pairing.approveResult = true
    co.wordsMatch(event: nil, button: NSButton())
    #expect(co.flow.pair == .connecting)
    pairing.onEvent?(.pairConnected)
    co.actions.keepAwake(false)
    #expect(co.flow.step == .hello)
    #expect(c.agentStarts == 1)
  }

  @Test func withoutAnInviteStartsMainAndOpensChatOnThisMac() async throws {
    let (co, pairing, c, h) = make(provisions: [.ok], signedIn: true, relay: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .join })
    co.actions.withoutInvite()
    #expect(await pumpUntil(3) { co.flow.step == .awake })
    co.actions.keepAwake(false)
    #expect(c.startNeedsServer == [false] && c.shown == 1)
    #expect(pairing.starts == 0)  // no code is attempted, so nothing can spin
    #expect(c.shown == 1)
    #expect(c.hellos == [false])  // the hello will not claim the phone is connected
    #expect(c.agentStarts == 1)
    #expect(c.closed == 1)
  }

  @Test func withAnInviteNothingIsMoved() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: true, relay: false, oldRelay: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.actions.getStarted(.ask)
    #expect(await pumpUntil(3) { co.flow.step == .join })
    co.send(.joinDone)  // the Join path as it runs today: a server was joined during setup
    #expect(c.setAsides == 0)
    #expect(co.extras.oldRelayNote == nil)
  }

  @Test func aFailedMacConnectionOffersAWayOutThatGoesOnWithoutAServer() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: true, relay: true, macPinned: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .thisMac })
    c.mac.onEvent?(.macFailed(OnboardingCopy.macFailed))
    #expect(co.flow.mac == .failed(OnboardingCopy.macFailed))
    co.actions.setUpWithoutServer()
    co.actions.keepAwake(false)
    #expect(co.flow.step == .hello)
    #expect(c.shown == 1 && c.closed == 1 && c.hellos == [false])
  }

  @Test func aFailedMoveIsToldToTheOwnerInPlainWords() async throws {
    for (outcome, line) in [
      (OldRelayLeftovers.Outcome.notMoved, JoinCopy.oldServerNotMoved),
      (.stuck(folder: "/home/alex/.config/talos/app/app-old-2026-12-13", names: ["bridge.key"]), JoinCopy.oldServerStuck(folder: "/home/alex/.config/talos/app/app-old-2026-12-13")),
    ] {
      let (co, _, _, h) = make(provisions: [.ok], signedIn: true, relay: false, oldRelay: true, moveOutcome: outcome)
      defer { try? FileManager.default.removeItem(atPath: h) }
      co.actions.getStarted(.ask)
      #expect(await pumpUntil(3) { co.flow.step == .join })
      co.actions.withoutInvite()
      #expect(co.extras.oldRelayNote == line)
    }
  }

  // MARK: the real wiring (OnboardingLive.wireOldRelay) and the real setup marker (written by runDownload), leftovers on a scratch disk

  private struct OldInstall {
    let h: String
    var talos: String { h + "/talos-home" }
    init(_ h: String) throws {
      self.h = h
      try FileManager.default.createDirectory(atPath: talos, withIntermediateDirectories: true)
    }
    func put(_ name: String, _ body: String = "old") throws {
      try body.write(toFile: talos + "/" + name, atomically: true, encoding: .utf8)
    }
    /// An earlier install: a relay, a key, phones, and a bridge that is gone; everything an hour old.
    func plant() throws {
      try put("bridge.env", "TALOS_APP_RELAY_URL=https://old-relay.example.com\n")
      try put("bridge.key", "KEY")
      try put("devices.json", "DEV")
      try FileManager.default.createDirectory(atPath: talos + "/join-keys", withIntermediateDirectories: true)
      try put("status.json", #"{"v":1,"pid":2147483000,"mode":"live","relay":{"connected":false},"updated_at":"2026-12-10T12:00:00Z"}"#)
      for n in try FileManager.default.contentsOfDirectory(atPath: talos) {
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-3600)], ofItemAtPath: talos + "/" + n)
      }
    }
    func has(_ n: String) -> Bool { OldRelayLeftovers.present(talos + "/" + n) }
    var folders: [String] { ((try? FileManager.default.contentsOfDirectory(atPath: talos)) ?? []).filter { $0.hasPrefix("app-old-") } }
  }

  private func realWiring(_ install: OldInstall, dropped: @escaping () -> Void) -> (inout OnboardingCoordinator.Deps) -> Void {
    { d in
      OnboardingLive.wireOldRelay(
        &d, userHome: install.h, talosHome: { install.talos }, configPath: install.h + "/desktop.json", dropRelay: dropped)
      d.hasRelay = { install.has("bridge.env") }
    }
  }

  @Test func throughTheRealWiringAFreshSetupShowsTheWarningAndThePressMovesTheOldFiles() async throws {
    let h = home()
    let install = try OldInstall(h)
    defer { try? FileManager.default.removeItem(atPath: h) }
    try install.plant()
    let dropped = DropCount()
    let (co, pairing, c, _) = make(
      provisions: [.ok], signedIn: true, relay: false, wire: realWiring(install) { dropped.n += 1 }, hOverride: h)
    #expect(co.flow.needsInviteChoice)
    co.actions.getStarted(.ask)  // runDownload writes the real setup marker before the invite screen
    #expect(OnboardingMarker.isPending(home: h))
    #expect(await pumpUntil(3) { co.flow.step == .join })
    let warning = try #require(co.extras.oldRelayWarning, "the marker exists, but the files are older than it: the warning shows")
    #expect(warning.contains("~/talos-home/app-old-") && warning.contains("paired again"))
    #expect(install.folders.isEmpty, "nothing moved before the press")
    co.actions.withoutInvite()
    let folder = try #require(install.folders.first)
    for n in ["bridge.env", "bridge.key", "devices.json", "join-keys"] {
      #expect(!install.has(n) && OldRelayLeftovers.present(install.talos + "/" + folder + "/" + n), Comment(rawValue: n))
    }
    #expect(install.has("status.json"), "not ours")
    #expect(dropped.n == 1)
    #expect(co.extras.oldRelayNote == JoinCopy.oldServerMoved(folder: "~/talos-home/" + folder))
    #expect(await pumpUntil(3) { co.flow.step == .awake })
    co.actions.keepAwake(false)
    #expect(c.startNeedsServer == [false] && pairing.starts == 0 && c.mac.starts == 0)
  }

  @Test func throughTheRealWiringAKeyNewerThanTheSetupMarkerMovesNothingAndTheOwnerIsNotStuck() async throws {
    let h = home()
    let install = try OldInstall(h)
    defer { try? FileManager.default.removeItem(atPath: h) }
    try install.plant()
    // provisioning runs after the marker is written: a Join in this setup would have made the key here
    let (co, pairing, c, _) = make(
      provisions: [.ok], signedIn: true, gate: { try? install.put("bridge.key", "JOINED") }, relay: false,
      wire: realWiring(install) {}, hOverride: h)
    co.actions.getStarted(.ask)
    #expect(await pumpUntil(3) { co.flow.step == .join })
    #expect(co.extras.oldRelayWarning == nil, "a file of this setup is there: nothing would move, so nothing is said")
    co.actions.withoutInvite()
    #expect(install.folders.isEmpty)
    #expect(try String(contentsOfFile: install.talos + "/bridge.key", encoding: .utf8) == "JOINED")
    #expect(install.has("bridge.env") && install.has("devices.json") && install.has("join-keys"))
    #expect(co.extras.oldRelayNote == JoinCopy.oldServerLeftInPlace)
    #expect(await pumpUntil(3) { co.flow.step == .awake }, "no dead end: setup goes on without a server")
    co.actions.keepAwake(false)
    #expect(c.startNeedsServer == [false] && pairing.starts == 0 && c.mac.starts == 0)
  }

  @Test func throughTheRealWiringAPlanThatChangedAfterTheWarningMovesNothingUntilTheOwnerSeesTheNewOne() async throws {
    let h = home()
    let install = try OldInstall(h)
    defer { try? FileManager.default.removeItem(atPath: h) }
    try install.plant()
    let (co, _, _, _) = make(provisions: [.ok], signedIn: true, relay: false, wire: realWiring(install) {}, hOverride: h)
    co.actions.getStarted(.ask)
    #expect(await pumpUntil(3) { co.flow.step == .join })
    #expect(co.extras.oldRelayWarning != nil)
    try FileManager.default.removeItem(atPath: install.talos + "/devices.json")  // what would move is no longer what the screen listed
    co.actions.withoutInvite()
    #expect(co.flow.step == .join && install.folders.isEmpty && install.has("bridge.key"), "nothing moved, the owner stays")
    co.actions.withoutInvite()  // the screen was refreshed, so this press matches what it shows
    #expect(install.folders.count == 1 && !install.has("bridge.key"))
    #expect(await pumpUntil(3) { co.flow.step == .awake })
    co.actions.keepAwake(false)
  }

  // MARK: #1362 R2-1: a setup that cannot reach a server has a way out, and the choice outlives a relaunch

  /// The marker closures the live wiring gives (`OnboardingLive.wireOldRelay`), over the test's own folder.
  private func markerWiring(_ h: String) -> (inout OnboardingCoordinator.Deps) -> Void {
    { d in
      d.localOnlyChosen = { OnboardingMarker.isLocalOnly(home: h) }
      d.rememberLocalOnly = { OnboardingMarker.setLocalOnly($0, home: h) }
    }
  }

  @Test func aStartThatCannotReachTheServerOffersSetUpWithoutAServerAndItGoesOnLocalOnly() async throws {
    let h = home()
    let (co, _, c, _) = make(provisions: [.ok], signedIn: true, relay: true, wire: markerWiring(h), hOverride: h)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.startReasons = [OnboardingCopy.startNoServer]
    co.send(.getStarted)
    #expect(await pumpUntil(3) { if case .failed = co.flow.start { return true } else { return false } })
    #expect(co.flow.step == .readiness && co.flow.offersSetUpWithoutServer)
    co.actions.setUpWithoutServer()
    co.actions.keepAwake(false)
    #expect(co.flow.step == .hello && co.flow.choseLocalSetup)
    #expect(c.shown == 1 && c.closed == 1 && c.hellos == [false])
    #expect(c.startNeedsServer == [true] && c.agentStarts == 1, "no second server wait")
    #expect(c.relayForgotten == 1, "the window lets go of the dead server before Talos is shown")
  }

  @Test func aLocalOnlyChoiceSurvivesARelaunchAndTheServerIsNotWaitedFor() async throws {
    let h = home()
    defer { try? FileManager.default.removeItem(atPath: h) }
    let (first, _, _, _) = make(provisions: [.ok], signedIn: true, relay: false, wire: markerWiring(h), hOverride: h)
    first.actions.getStarted(.ask)  // runDownload writes the setup marker
    #expect(await pumpUntil(3) { first.flow.step == .join })
    #expect(OnboardingMarker.isPending(home: h) && !OnboardingMarker.isLocalOnly(home: h))
    first.actions.withoutInvite()
    #expect(OnboardingMarker.isLocalOnly(home: h))
    // the app is opened again: a relay is known (an old one), the marker says setup is going on
    let (again, _, c2, _) = make(
      provisions: [.ok], signedIn: true, relay: true, oldRelay: true, oldRelayFresh: false, wire: markerWiring(h), hOverride: h)
    #expect(again.flow.choseLocalSetup && !again.flow.needsInviteChoice)
    again.send(.getStarted)
    #expect(await pumpUntil(3) { again.flow.step == .awake })
    again.actions.keepAwake(false)
    #expect(c2.startNeedsServer == [false])
  }

  /// Setup opens again in the same run on the same coordinator: a code the owner never scanned was cancelled with the window, so it is
  /// not drawn again; choosing the phone makes a new enrollment.
  @Test func reopeningSetupAfterClosingOnTheCodeShowsThePhoneChoiceAndANewEnrollment() async throws {
    let (co, pairing, _, h) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    co.actions.choosePhone()
    pairing.onEvent?(.pairLink("https://r.example/enroll#old"))
    #expect(co.flow.pair == .scan(link: "https://r.example/enroll#old"))
    co.windowClosed()
    #expect(pairing.cancels == 1)
    #expect(co.flow.step == .phone && co.flow.pair == .starting, "the cancelled code is still on the setup screen")
    co.actions.choosePhone()  // setup opened again: the phone, chosen again
    #expect(pairing.starts == 2, "a fresh enrollment")
    pairing.onEvent?(.pairLink("https://r.example/enroll#new"))
    #expect(co.flow.pair == .scan(link: "https://r.example/enroll#new"))
  }

  // MARK: the agent starts before pairing is offered (install review F, S4)

  @Test func thisMacIsConnectedBeforeThePhoneAndChatOpensOnlyAfterThat() async throws {
    var fronted = 0
    let (co, pairing, c, h) = make(provisions: [.ok], signedIn: true, wire: { $0.showSetup = { fronted += 1 } }, macPinned: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.windowOpened()
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .thisMac })
    #expect(c.shown == 0 && pairing.starts == 0)
    c.mac.onEvent?(.macPaired)
    #expect(co.flow.step == .phone)
    #expect(fronted == 1, "the big window had the connect press: setup comes back in front")
    co.actions.choosePhone()
    #expect(pairing.starts == 1)
    pairing.onEvent?(.pairLink("https://r.example/enroll#abc"))
    pairing.onEvent?(.pairWords(["amber", "falcon", "river", "stone"]))
    co.wordsMatch(event: nil, button: NSButton())
    pairing.onEvent?(.pairConnected)
    co.actions.keepAwake(false)
    #expect(c.log == ["start", "show"], "the chat window opens last, once Talos runs and this Mac is signed in")
    #expect(c.closed == 1)
  }

  @Test func aFailedThisMacTriesAgainAndNeverOpensChat() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: true, macPinned: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .thisMac })
    co.send(.connectMacPressed)
    c.mac.onEvent?(.macFailed(OnboardingCopy.macFailed))
    #expect(co.flow.mac == .failed(OnboardingCopy.macFailed))
    co.actions.macTryAgain()
    #expect(c.mac.starts == 1 && co.flow.mac == .working, "the four words only, from the press of Try again")
    #expect(c.shown == 0 && c.closed == 0)
  }

  /// S4: a start that fails keeps its own screen: the reason, Start again, Report a bug. The window is never closed on it.
  @Test func aFailedStartKeepsTheScreenWithTheReasonAndStartAgainWorks() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.startReasons = ["Another agent is already using this account."]
    co.send(.getStarted)
    #expect(await pumpUntil(3) { if case .failed = co.flow.start { return true } else { return false } })
    #expect(co.flow.step == .readiness && co.flow.start == .failed("Another agent is already using this account."))
    #expect(c.closed == 0 && c.shown == 0)
    co.actions.startAgain()
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    #expect(c.agentStarts == 2)
  }

  /// #1432 item 4: a start the helper refused because Claude is signed out leads to the app's own sign-in step (the Claude row's Sign in
  /// button), not to the failed screen that carries the Terminal command.
  @Test func aSignInRefusalLeadsToTheAppsOwnSignInStepNotTheTerminalCommand() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.startNeedsSignIn = true
    c.startReasons = ["Talos is not signed in to Claude. Run `claude auth login` in a Terminal."]
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.claude == .signIn })
    #expect(co.flow.step == .readiness && co.flow.start == .idle, "no failed screen, no Terminal command: \(co.flow.start)")
    #expect(co.flow.claudeRow.detail == OnboardingCopy.rowSignIn)
  }

  /// #1393: the failed Start screen offers "Fix it and start" only when the helper's refusal names an older helper; the
  /// button asks the install again (once), then starts again.
  @Test func theReplaceButtonShowsOnlyForTheOldHelperRefusalAndAsksTheInstallThenStartsAgain() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.startReasons = ["The old background helper would not stop, so the app did not replace it.", "Talos is taking too long to start."]
    co.send(.getStarted)
    #expect(await pumpUntil(3) { if case .failed = co.flow.start { return true } else { return false } })
    #expect(co.extras.replaceHelperOffered)
    co.actions.replaceHelper()
    #expect(c.replaces == 0 || c.replaces == 1)
    #expect(await pumpUntil(3) { co.flow.step == .phone || c.agentStarts == 2 })
    #expect(c.replaces == 1, "the install was asked again once")
    let order = c.log.filter { $0 == "start" || $0 == "replace" }
    #expect(order == ["start", "replace", "start"], "the replace comes before the second start: \(order)")
    #expect(!co.extras.replaceHelperOffered)
    // any other refusal: no button
    let (co2, _, c2, h2) = make(provisions: [.ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h2) }
    c2.startReasons = ["Talos is taking too long to start."]
    co2.send(.getStarted)
    #expect(await pumpUntil(3) { if case .failed = co2.flow.start { return true } else { return false } })
    #expect(!co2.extras.replaceHelperOffered)
    co2.actions.replaceHelper()
    await pump(0.2)
    #expect(c2.replaces == 0, "a press without the offer does nothing")
  }

}

/// The phone step on the real `PairingController`: a real child on a real pty prints what `talos-app enroll` prints for the name "Phone".
@Suite("Onboarding phone pairing (real enroll child)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct LivePhonePairingGuiTests {
  struct World {
    var dir: String
    var web: WebController
    var relay: FakeRelay
    var cfg: DesktopConfig
  }

  func world() async throws -> World {
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-ob-phone-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let relay = try FakeRelay { _ in
      .init(body: "<script>window.talosNative={receive:function(j){}};\(talosPost)({type:'ready',shell_api:1,features:[],signed_in:false})</script>")
    }
    let web = WebController()
    web.openExternal = { _ in }
    web.configure(relay: relay.relay)
    web.prepare()
    #expect(await pumpUntil(4) { web.pageReady })
    writeScript(dir + "/talos-app", """
      #!/bin/bash
      echo "$@" > '\(dir)/args'
      echo 'Open this link on the device you want to add (it works once, for 10 minutes):'
      echo '\(relay.origin)/enroll#0123456789ABCDEFGHJKMNPQRS'
      sleep 0.2
      printf 'Pin "Phone" [aardvark adroitness absurd adviser]? [y/N] '
      IFS= read -r ans; printf '%s' "$ans" >> '\(dir)/answer'
      exit 0
      """)
    var cfg = DesktopConfig.defaults
    cfg.talosAppCommand = [dir + "/talos-app"]
    return World(dir: dir, web: web, relay: relay, cfg: cfg)
  }

  func armed(_ p: PairingController) {
    p.readDelay = 0.05
    p.pinWait = PairingSession.defaultPinWait
    p.exitGrace = 15
    p.writeOverride = nil
    p.front = { _ in }
  }

  func answer(_ w: World) -> String { (try? String(contentsOfFile: w.dir + "/answer", encoding: .utf8)) ?? "" }

  /// A real `NSButton` in a real window, and a click event on it (`pid` 0: the owner's hand; another: a program).
  func button() -> (NSWindow, NSButton) {
    let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 100), styleMask: [.titled], backing: .buffered, defer: false)
    win.isReleasedWhenClosed = false
    let b = FirstMouseButton(title: "The words match", target: nil, action: nil)
    b.frame = NSRect(x: 20, y: 20, width: 160, height: 44)
    win.contentView?.addSubview(b)
    return (win, b)
  }

  @Test func theLinkTheWordsAndTheOwnersYesGoThroughTheRealController() async throws {
    let w = try await world()
    defer { w.relay.stop() }
    let p = PairingController.shared
    armed(p)
    var events: [OnboardingFlow.Event] = []
    let live = LivePhonePairing(config: { w.cfg }, web: w.web, controller: p)
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(8) { events.contains(.pairWords(["aardvark", "adroitness", "absurd", "adviser"])) })
    #expect(events.contains(.pairLink("\(w.relay.origin)/enroll#0123456789ABCDEFGHJKMNPQRS")))
    // the program was asked for a phone, not for this Mac, and no sign-in window opened for it
    #expect((try String(contentsOfFile: w.dir + "/args", encoding: .utf8)).contains("--label Phone"))
    #expect(p.panelForTest == nil)
    let (win, b) = button()
    let at = b.convert(NSPoint(x: b.bounds.midX, y: b.bounds.midY), to: nil)
    // a program's click (another process id) is refused: nothing is written
    let program = try guiMouse(.leftMouseUp, in: win, at: at, pid: 4242)
    #expect(!live.approve(event: program, button: b))
    #expect(!live.approve(event: nil, button: b))  // an Accessibility press has no mouse event
    await pump(0.3)
    #expect(answer(w) == "")
    #expect(!events.contains(.pairConnected))
    // the owner's own click goes through, once. The screen may have laid out again since the refused click (the button moves), so the
    // owner's click is aimed at the button where it is now, made only once Confirm is enabled (a click is counted for under a second).
    #expect(await pumpUntil(3) { p.confirmEnabled })
    let (nowWin, nowB) = button()
    let hand = try guiMouse(.leftMouseUp, in: nowWin, at: nowB.convert(NSPoint(x: nowB.bounds.midX, y: nowB.bounds.midY), to: nil), pid: 0)
    #expect(live.approve(event: hand, button: nowB))
    #expect(!live.approve(event: hand, button: nowB))  // a second yes writes nothing
    #expect(await pumpUntil(8) { events.contains(.pairConnected) })
    #expect(answer(w) == "y")
    live.cancel()
  }

  /// R1-1: a phone start with nowhere to connect it says so at once, every time, and never leaves the screen spinning.
  @Test func aPhoneStartWithNoPlaceToConnectNeverSpins() async throws {
    let w = try await world()
    defer { w.relay.stop() }
    let bare = WebController()  // no relay configured
    #expect(bare.relay == nil)
    let p = PairingController.shared
    armed(p)
    var events: [OnboardingFlow.Event] = []
    let live = LivePhonePairing(config: { w.cfg }, web: bare, controller: p)
    live.onEvent = { events.append($0) }
    live.start()
    live.start()  // a retry is told again, not swallowed as "the same as before"
    #expect(events == [.pairFailed(OnboardingCopy.pairFailed), .pairFailed(OnboardingCopy.pairFailed)])
    // and the controller itself, started for a phone with no relay, fails the phone run (the purpose is set first)
    p.start(config: w.cfg, web: bare, purpose: .phone)
    #expect(p.purpose == .phone)
    if case .failed = p.phase {} else { Issue.record("a phone run with no relay must fail, not wait") }
    p.start(config: w.cfg, web: bare, purpose: .phone)
    #expect(events.count == 4)  // the second failure of the same text reached the listener
  }

  /// R1-7: a child that ignores the polite end is ended by force; the next code comes, or a plain error. Never a spin.
  @Test func aStuckOldChildIsKilledAndTheNewCodeComes() async throws {
    let w = try await world()
    defer { w.relay.stop() }
    writeScript(w.dir + "/talos-app", """
      #!/bin/bash
      trap '' TERM HUP
      echo 'Open this link on the device you want to add (it works once, for 10 minutes):'
      echo '\(w.relay.origin)/enroll#0123456789ABCDEFGHJKMNPQRS'
      sleep 0.2
      printf 'Pin "Phone" [aardvark adroitness absurd adviser]? [y/N] '
      while true; do sleep 0.2; done
      """)
    let p = PairingController.shared
    armed(p)
    var events: [OnboardingFlow.Event] = []
    let live = LivePhonePairing(config: { w.cfg }, web: w.web, controller: p)
    live.endWait = 0.4
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(8) { events.contains { if case .pairWords = $0 { return true } else { return false } } })
    live.decline()
    #expect(await pumpUntil(3) { p.phase == .mismatch })
    #expect(p.isRunning)  // it ignored the polite end
    let links = events.filter { if case .pairLink = $0 { return true } else { return false } }.count
    live.start()
    #expect(await pumpUntil(10) { events.filter { if case .pairLink = $0 { return true } else { return false } }.count > links })
    #expect(!events.contains(.pairFailed(OnboardingCopy.pairFailed)))
    live.cancel()
    p.killChild()
  }

  @Test func theyDontMatchNeverWritesYesAndConnectsNothingThenAFreshCodeComes() async throws {
    let w = try await world()
    defer { w.relay.stop() }
    let p = PairingController.shared
    armed(p)
    var events: [OnboardingFlow.Event] = []
    let live = LivePhonePairing(config: { w.cfg }, web: w.web, controller: p)
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(8) { events.contains { if case .pairWords = $0 { return true } else { return false } } })
    live.decline()
    #expect(await pumpUntil(5) { p.phase == .mismatch })
    await pump(0.6)
    #expect(!answer(w).hasPrefix("y"))  // never a yes
    #expect(!events.contains(.pairConnected))
    #expect(p.phase == .mismatch)
    let links = events.filter { if case .pairLink = $0 { return true } else { return false } }.count
    live.start()  // the next code
    #expect(await pumpUntil(8) { events.filter { if case .pairLink = $0 { return true } else { return false } }.count > links || p.link != nil })
    live.cancel()
  }
}
