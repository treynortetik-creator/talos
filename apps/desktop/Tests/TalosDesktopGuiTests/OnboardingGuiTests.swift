import AppKit
import Combine
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

@MainActor
final class FakePairing: PhonePairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  var starts = 0
  func start() { starts += 1 }
  func approve(event: NSEvent?, button: NSButton) -> Bool { true }
  func decline() {}
  func cancel() {}
}

@MainActor
final class FakeMacPairing: MacPairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  var starts = 0
  func start() { starts += 1 }
  func cancel() {}
}

final class FakeApps: AppActivating, @unchecked Sendable {
  func isRunning(bundleID: String) -> Bool { false }
  func yieldActivation(toBundleID: String) {}
  func activate(bundleID: String) -> Bool { false }
  var frontmostBundleId: String? { nil }
}

@MainActor
final class Counts {
  var reinstalls = 0
  var setAsides = 0
  var oldRelayFiles: [String] = []
  var provisions = 0
  var agentStarts = 0
  var startNeedsServer: [Bool] = []
  var startReasons: [String] = []
  let mac = FakeMacPairing()
  var log: [String] = []
  var shown = 0
  var relayForgotten = 0
  var closed = 0
  var ignoredSpace: [Bool] = []
  var hellos: [Bool] = []
  var facts: ReadyFacts?
}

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

@Suite("Onboarding coordinator", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingCoordinatorGuiTests {
  func home() -> String {
    (TestTemp.base as NSString).appendingPathComponent("talos-ob-home-" + UUID().uuidString.prefix(8))
  }

  func make(
    provisions: [ProvisionOutcome], signedIn: Bool? = true, online: @escaping () -> Bool = { true }, signIn: ClaudeSignInCoordinator = .init(),
    claude: String? = nil,
    relay: Bool = true, oldRelay: Bool = false, oldRelayFresh: Bool = true,
    wire: ((inout OnboardingCoordinator.Deps) -> Void)? = nil, hOverride: String? = nil, macPinned: Bool = true,
    autoStart: Bool = true, sdk: Bool = false, pollLimit: TimeInterval = 1, settledPoll: TimeInterval = 0.25, factsOverride: (@MainActor () -> ReadyFacts?)? = nil
  ) -> (OnboardingCoordinator, FakePairing, Counts, String) {
    let c = Counts()
    let h = hOverride ?? home()
    let pairing = FakePairing()
    var d = OnboardingCoordinator.Deps(pairing: pairing)
    d.home = h
    d.choosePermissionMode = { _ in }
    var queue = provisions
    d.provision = { progress, _, ignoreSpace in
      c.provisions += 1
      c.ignoredSpace.append(ignoreSpace)
      // the live run reports no progress before it stops for want of space (OnboardingLive.provision checks first)
      if case .needSpace? = queue.first {} else { progress(40) }
      return queue.isEmpty ? .ok : queue.removeFirst()
    }
    d.isOnline = { online() }
    d.checkSignIn = { .init(claude: claude, env: ProcessInfo.processInfo.environment, signedIn: signedIn) }
    d.signIn = signIn
    c.facts = .fake(signedIn: signedIn == true)
    d.readFacts = {
      await MainActor.run {
        return factsOverride?() ?? c.facts
      }
    }
    d.isSdkRuntime = { sdk }
    d.readinessPoll = 0.05
    d.settledPoll = settledPoll
    d.signInPollLimit = pollLimit
    d.startTalos = { needsServer in
      c.agentStarts += 1
      c.startNeedsServer.append(needsServer)
      c.log.append("start")
      return c.startReasons.isEmpty ? nil : c.startReasons.removeFirst()
    }
    d.startNeedsSignIn = { false }
    d.macPairing = c.mac
    d.thisMacPinned = { macPinned }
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
      oldRelayThere && !c.oldRelayFiles.isEmpty
        ? OldRelayLeftovers.Plan(files: c.oldRelayFiles, folder: h + "/talos-home/app-old-2026-12-13") : nil
    }
    d.oldRelayPlan = { planNow() }
    d.setAsideOldRelay = { shown in
      c.setAsides += 1
      guard planNow() == shown else { return .changed }  // the real one (OldRelayLeftovers.setAside) refuses the same way
      guard planNow() != nil else { return .nothing }
      oldRelayThere = false
      return .moved(folder: "/home/alex/.config/talos/app/app-old-2026-12-13")
    }
    d.requestHello = { c.hellos.append($0) }
    d.closeWindow = { c.closed += 1 }
    d.offlinePoll = 0.05
    d.toolsPoll = 0.05
    d.toolsInstalling = { false }
    d.appleApps = FakeApps()
    d.askAppleAgain = { c.reinstalls += 1 }
    d.readyHold = 0.15
    d.frontInterval = 0.02
    wire?(&d)
    let co = OnboardingCoordinator(deps: d)
    // the owner pressing Start the moment it lights, so the older tests keep reading as before; `autoStart: false` is the real screen
    if autoStart { pressStartWhenLit(co) }
    return (co, pairing, c, h)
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
    #expect(c.provisions == 2 && co.flow.download == .done)
  }

  @Test func aWindowClosedWhileOfflineGoesOnByItselfWhenItOpensAgainAndTheNetIsBack() async throws {
    var online = false
    let (co, _, _, h) = make(provisions: [.failed(message: "x", onTools: false), .ok], signedIn: true, online: { online })
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { if case .offline = co.flow.download { return true } else { return false } })
    co.windowClosed()
    online = true
    co.windowOpened()
    #expect(await pumpUntil(3) { co.flow.step == .phone })
  }

  @Test func notEnoughSpaceHoldsBackAppleAndTryAgainChecksAgain() async throws {
    let (co, _, c, h) = make(provisions: [.needSpace(have: 19_160_000_000), .needSpace(have: 19_160_000_000), .ok], signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.tools == .needSpace(have: 19_160_000_000) })
    #expect(co.flow.step == .appleTools && c.provisions == 1 && c.reinstalls == 0)
    co.actions.recheckSpace()  // still short: the same screen, a second look
    #expect(await pumpUntil(3) { c.provisions == 2 })
    #expect(co.flow.tools == .needSpace(have: 19_160_000_000) && c.ignoredSpace == [false, false])  // Try again keeps the check
    co.actions.recheckSpace()  // room now: the run goes on
    #expect(await pumpUntil(5) { co.flow.step == .phone })
    #expect(c.provisions == 3)
  }

  @Test func withAnInviteNothingIsMoved() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: true, relay: false, oldRelay: true)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.actions.getStarted(.ask)
    #expect(await pumpUntil(3) { co.flow.step == .join })
    co.send(.joinDone)  // the Join path as it runs today: a server was joined during setup
    #expect(c.setAsides == 0 && co.extras.oldRelayNote == nil)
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
    #expect(await pumpUntil(3) { co.flow.step == .hello })
  }

  // MARK: #1362 R2-1: a setup that cannot reach a server has a way out, and the choice outlives a relaunch

  private func markerWiring(_ h: String) -> (inout OnboardingCoordinator.Deps) -> Void {
    { d in
      d.localOnlyChosen = { OnboardingMarker.isLocalOnly(home: h) }
      d.rememberLocalOnly = { OnboardingMarker.setLocalOnly($0, home: h) }
    }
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
    #expect(await pumpUntil(3) { again.flow.step == .hello })
    #expect(c2.startNeedsServer == [false])
  }

  // MARK: the agent starts before pairing is offered (install review F, S4)

  @Test func thisMacIsConnectedBeforeThePhoneAndChatOpensOnlyAfterThat() async throws {
    var fronted = 0
    let (co, pairing, c, h) = make(provisions: [.ok], signedIn: true, wire: { $0.showSetup = { fronted += 1 } }, macPinned: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    co.windowOpened()
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .thisMac })
    #expect(fronted == 1, "Talos is ready: setup comes in front, whatever the person did meanwhile")
    #expect(c.shown == 0 && pairing.starts == 0)
    c.mac.onEvent?(.macPaired)
    #expect(co.flow.step == .phone)
    #expect(fronted == 2, "the big window had the connect press: setup comes back in front")
    co.actions.choosePhone()
    #expect(pairing.starts == 1)
    pairing.onEvent?(.pairLink("https://r.example/enroll#abc"))
    pairing.onEvent?(.pairWords(["amber", "falcon", "river", "stone"]))
    co.wordsMatch(event: nil, button: NSButton())
    pairing.onEvent?(.pairConnected)
    #expect(c.log == ["start", "show"] && c.closed == 1, "the chat window opens last, once Talos runs and this Mac is signed in")
  }

  @Test func startWaitsForClaudeAndAFailedStartKeepsTheScreenWithTheReasonAndStartAgainWorks() async throws {
    let (co, _, c, h) = make(provisions: [.ok], signedIn: false, autoStart: false)
    defer { try? FileManager.default.removeItem(atPath: h) }
    c.startReasons = ["Another agent is already using this account."]
    co.send(.getStarted)
    #expect(await pumpUntil(3) { co.flow.step == .readiness && co.flow.claude == .signIn })
    co.actions.startTalos()
    #expect(c.agentStarts == 0 && co.flow.start == .idle)
    c.facts = .fake()  // signed in somewhere else: the screen keeps looking, slowly, and notices
    #expect(await pumpUntil(5) { co.flow.claude == .ready })
    co.actions.startTalos()
    #expect(await pumpUntil(3) { co.flow.start == .failed("Another agent is already using this account.") && co.flow.step == .readiness })
    #expect(c.closed == 0 && c.shown == 0)
    co.actions.startAgain()
    #expect(await pumpUntil(3) { co.flow.step == .phone })
    #expect(c.agentStarts == 2)
  }
}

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
    cfg.env["TALOS_APP_HOME"] = dir
    return World(dir: dir, web: web, relay: relay, cfg: cfg)
  }

  func armed(_ p: PairingController, connectWait: TimeInterval = 60) {
    (p.readDelay, p.connectWait) = (0.05, connectWait)
    p.pinWait = PairingSession.defaultPinWait
    p.exitGrace = 15
    p.front = { _ in }
  }

  func answer(_ w: World) -> String { (try? String(contentsOfFile: w.dir + "/answer", encoding: .utf8)) ?? "" }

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
    let p = PairingController.shared
    defer { w.relay.stop(); p.connectWait = 60 }
    armed(p, connectWait: 0.5)
    var events: [OnboardingFlow.Event] = []
    let live = LivePhonePairing(config: { w.cfg }, web: w.web, controller: p)
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(8) { events.contains(.pairWords(["aardvark", "adroitness", "absurd", "adviser"])) })
    #expect(events.contains(.pairLink("\(w.relay.origin)/enroll#0123456789ABCDEFGHJKMNPQRS")))
    #expect(p.panelForTest == nil)  // no sign-in window for a phone
    let (win, b) = button()
    let at = b.convert(NSPoint(x: b.bounds.midX, y: b.bounds.midY), to: nil)
    let program = try guiMouse(.leftMouseUp, in: win, at: at, pid: 4242)
    #expect(!live.approve(event: program, button: b))
    #expect(!live.approve(event: nil, button: b))  // an Accessibility press has no mouse event
    await pump(0.3)
    #expect(answer(w) == "")
    #expect(!events.contains(.pairConnected))
    // the owner's own click goes through, once: aimed at the button where it is now, and only once Confirm is enabled
    #expect(await pumpUntil(3) { p.confirmEnabled })
    let (nowWin, nowB) = button()
    let hand = try guiMouse(.leftMouseUp, in: nowWin, at: nowB.convert(NSPoint(x: nowB.bounds.midX, y: nowB.bounds.midY), to: nil), pid: 0)
    #expect(live.approve(event: hand, button: nowB))
    #expect(!live.approve(event: hand, button: nowB))  // a second yes writes nothing
    #expect(await pumpUntil(8) { answer(w) == "y" && !p.isRunning })
    #expect(await pumpUntil(4) { events.contains(.pairFailed(OnboardingCopy.pairNotYet)) })
    #expect(!events.contains(.pairConnected) && !p.isBusy, "the phone is not on the list yet: said, and looked for further beside the rest")
    let entry = #"{"devices":[{"id":"d_abcdefghijklmnopqrst","fingerprint":["aardvark","adroitness","absurd","adviser"],"pinned_at":"\#(PairingConfirmGuiTests.iso(Date()))"}]}"#
    try Data(entry.utf8).write(to: URL(fileURLWithPath: w.dir + "/devices.json"))
    #expect(await pumpUntil(8) { events.contains(.pairConnected) })
    live.cancel()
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
    #expect(await pumpUntil(5) { p.phase == .mismatch && !p.isRunning })  // the child has read its answer and ended
    #expect(answer(w) == "n")  // never a yes
    #expect(!events.contains(.pairConnected) && p.phase == .mismatch)
    let links = events.filter { if case .pairLink = $0 { return true } else { return false } }.count
    live.start()  // the next code
    #expect(await pumpUntil(8) { events.filter { if case .pairLink = $0 { return true } else { return false } }.count > links })
    live.cancel()
  }
}
