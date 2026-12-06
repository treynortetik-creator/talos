import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop

/// The live pieces of the setup's "Starting Talos" and "Connect this Mac" steps: what counts as the bridge being online, what Report a bug
/// does, and this Mac's chat window sign-in on the real controller (a real child on a real pty that prints what `talos-app enroll` prints).
@Suite("Onboarding start and this Mac (live)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct OnboardingStartLiveGuiTests {
  /// Waits for slow things (an enroll child's words) stretch with the machine's load: the gate's own factor (3 on a small machine), at least 4x here.
  func scaled(_ seconds: TimeInterval) -> TimeInterval {
    seconds * max(4, Double(ProcessInfo.processInfo.environment["TALOS_TEST_TIME_FACTOR"] ?? "") ?? 1)
  }

  func scratch() throws -> String {
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-ob-test-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    return dir
  }

  @Test func copyDetailsPutsARedactedBlockOnThePasteboardAndOpensNothing() {
    let pb = NSPasteboard(name: NSPasteboard.Name("talos-ob-test-\(UUID().uuidString.prefix(8))"))
    OnboardingLive.copyDetails(
      reason: "Talos can't find /Users/alex/.local/bin/claude", step: "Starting Talos", version: "0.1.9", home: "/Users/alex", user: "alex", pasteboard: pb)
    let text = pb.string(forType: .string) ?? ""
    #expect(text == "Talos 0.1.9\nStep: Starting Talos\nTalos can't find ~/.local/bin/claude")
    #expect(!text.contains("alex") && !text.contains("/Users"))
  }

  /// A scripted supervisor: the phases it will read in turn, the status text it shows, and how many times a start was asked for.
  @MainActor final class Script {
    var phases: [Supervisor.Phase]
    var begins = 0
    var status: Data?
    var unreachable = false
    var clock = Date()
    init(_ p: [Supervisor.Phase]) { phases = p }
    func phase() -> Supervisor.Phase { phases.count > 1 ? phases.removeFirst() : phases[0] }
  }

  func wait(_ sc: Script, needsServer: Bool = false, bound: TimeInterval = 5) async -> String? {
    await OnboardingLive.waitForStart(
      phase: { sc.phase() }, unreachable: { sc.unreachable }, begin: { sc.begins += 1; return true }, whyNot: { "" }, statusData: { sc.status },
      needsServer: needsServer, bound: bound, interval: 0.01)
  }

  @Test func aStartAskedWhileStoppingIsAskedForOnceMoreWhenTheAgentSettlesWithNoReason() async {
    let sc = Script([.stopping, .stopping, .idle, .starting, .running])
    #expect(await wait(sc) == nil)
    #expect(sc.begins == 2, "the first start was dropped by the supervisor; the second one took")
  }

  @Test func aStartFromAnIdleAgentIsNeverAskedTwice() async {
    let sc = Script([.idle, .idle, .starting, .running])
    #expect(await wait(sc) == nil)
    #expect(sc.begins == 1, "right after Start the phase can still read idle: that is not a dropped start")
  }

  /// Start again after a failed start: the supervisor still reads the old failure until its queued start publishes. That old sentence
  /// must not end the new wait; one press has to reach running.
  @Test func startAgainAfterAFailedStartIgnoresTheStaleFailureUntilThePhaseMovesOn() async {
    let old = Supervisor.Phase.stopped(.startFailed("Talos couldn't start."))
    let sc = Script([old, old, old, .starting, .running])
    #expect(await wait(sc) == nil, "the stale failure ended the wait")
    #expect(sc.begins == 1)
  }

  @Test func theSameFailureAgainAfterThePhaseLeftItIsARealFailure() async {
    let old = Supervisor.Phase.stopped(.startFailed("Talos couldn't start."))
    let why = await wait(Script([old, .starting, old]))
    #expect(why != nil && why != OnboardingCopy.startSlow)
  }

  /// Start again that fails again the same way before the phase ever moves (no Claude, a missing agent folder, the same holders): the
  /// phase rewrites an equal value, so it never "leaves". The reason must come within a few seconds, not at the 90 second bound.
  @Test func theSameFailureAgainBeforeThePhaseMovesIsSaidWithinSecondsNotAtTheBound() async {
    let old = Supervisor.Phase.stopped(.startFailed("Talos couldn't find Claude."))
    let sc = Script([old])
    let start = sc.clock
    let why = await OnboardingLive.waitForStart(
      phase: { sc.clock = sc.clock.addingTimeInterval(0.5); return sc.phase() }, unreachable: { false }, begin: { sc.begins += 1; return true },
      whyNot: { "" }, statusData: { nil }, needsServer: false, bound: 90, interval: 0.001, now: { sc.clock })
    guard case .notRunning(let said?) = old.pairingState else { Issue.record("a failed start has a sentence"); return }
    #expect(why == said, "the same failure, said as itself")
    #expect(sc.clock.timeIntervalSince(start) < 10, "said after \(sc.clock.timeIntervalSince(start)) s, not at the bound")
    #expect(sc.begins == 1)
  }

  @Test func aStartHeldByTheTerminalNotAnsweringShowsThatReasonAtTheBound() async {
    let sc = Script([.starting])
    sc.unreachable = true
    let why = await wait(sc, bound: 0.1)
    #expect(why == SupervisorNotice.agentUnreachable(name: nil) && why != OnboardingCopy.startSlow)
  }

  @Test func aRunningAgentWhoseStatusCannotBeReadSaysSoAtTheBound() async {
    let sc = Script([.running])
    #expect(await wait(sc, needsServer: true, bound: 0.1) == OnboardingCopy.startNoStatus)
  }

  @Test func anAgentAlreadyRunningIsNotStartedAgain() async {
    let sc = Script([.running])
    #expect(await wait(sc) == nil && sc.begins == 0)
  }

  // MARK: the page's Start again, when it is answered

  @Test func thePagesStartAgainIsAnsweredOnlyWhenThisWindowsTryIsOver() {
    func ok(_ phase: PairingPhase, purpose: PairingPurpose = .thisMac, running: Bool = false, pending: Bool = false, setup: Bool = false, since: TimeInterval? = nil) -> Bool {
      PairingController.pageRestartAllowed(purpose: purpose, running: running, starting: false, phase: phase, restartPending: pending, setupMacActive: setup, sinceLast: since)
    }
    #expect(ok(.idle) && ok(.failed("x")) && ok(.mismatch) && ok(.waiting), "ended, or a code nobody used (expired)")
    #expect(!ok(.confirm(["a", "b", "c", "d"])) && !ok(.done("x")), "the owner is answering, or has")
    #expect(ok(.confirm(["a", "b", "c", "d"]), setup: true), "setup's own Connect this Mac step owns the page's Start again")
    #expect(!ok(.waiting, purpose: .phone, running: true), "never over a phone's try")
    #expect(ok(.idle, purpose: .phone, running: false), "a phone try that is over is not in the way")
    #expect(!ok(.idle, pending: true), "a restart is already waiting")
    #expect(!ok(.idle, since: 3) && ok(.idle, since: 11), "at most one per ten seconds")
  }

  @Test func thePagesStartAgainIsCountedOnlyWhenAnswered() {
    let p = PairingController.shared
    var t = Date()
    p.now = { t }
    defer { p.now = Date.init }
    let first = p.acceptPageRestart(setupMacActive: true)
    t = t.addingTimeInterval(2)
    let second = p.acceptPageRestart(setupMacActive: true)
    t = t.addingTimeInterval(20)
    let third = p.acceptPageRestart(setupMacActive: true)
    #expect(first && !second && third)
  }

  @Test func thisMacWithNoServerFailsAtOnceAndNeverSpins() {
    let live = LiveMacPairing(config: { .defaults }, web: WebController(), controller: PairingController.shared)
    var events: [OnboardingFlow.Event] = []
    live.onEvent = { events.append($0) }
    live.start()
    #expect(events == [.macFailed(OnboardingCopy.macFailed)])
  }

  /// A real enroll child (prints the four words, then waits), a page on a fake relay, and the controller armed the way the pairing suites arm it.
  func macWorld(signedIn: Bool = false, deviceName: String = "Mac app") async throws -> (dir: String, relay: FakeRelay, web: WebController, cfg: DesktopConfig, p: PairingController) {
    let dir = try scratch()
    let relay = try FakeRelay { _ in
      .init(body: "<script>window.talosNative={receive:function(j){}};\(talosPost)({type:'ready',shell_api:1,features:[],signed_in:\(signedIn)})</script>")
    }
    let web = WebController()
    web.openExternal = { _ in }
    web.configure(relay: relay.relay)
    web.prepare()
    #expect(await pumpUntil(4) { web.pageReady })
    writeScript(dir + "/talos-app", """
      #!/bin/bash
      echo run >> '\(dir)/runs'
      echo 'Open this link on the device you want to add (it works once, for 10 minutes):'
      echo '\(relay.origin)/enroll#0123456789ABCDEFGHJKMNPQRS'
      sleep 0.2
      printf 'Pin "\(deviceName)" [aardvark adroitness absurd adviser]? [y/N] '
      sleep 30
      """)
    var cfg = DesktopConfig.defaults
    cfg.talosAppCommand = [dir + "/talos-app"]
    let p = PairingController.shared
    // the controller is one shared object: whatever an earlier test (a failed one included) left on it is ended and forgotten first
    p.onRestart = nil
    NewPairCodeRoute.asked = nil
    p.cancel()
    if !(await pumpUntil(scaled(5)) { !p.isRunning }) {
      p.killChild()
      _ = await pumpUntil(scaled(5)) { !p.isRunning }
    }
    p.readDelay = 0.05
    p.pinWait = PairingSession.defaultPinWait
    p.exitGrace = 15
    p.writeOverride = nil
    p.front = { _ in }
    return (dir, relay, web, cfg, p)
  }

  /// The owner closing the small window with its X ends the try: setup must say so, never go on showing "Connecting this Mac".
  @Test func closingTheSmallWindowEndsThisMacAsClosedNotAsAnEndlessWait() async throws {
    let w = try await macWorld()
    defer { try? FileManager.default.removeItem(atPath: w.dir); w.relay.stop() }
    let live = LiveMacPairing(config: { w.cfg }, web: w.web, controller: w.p)
    var events: [OnboardingFlow.Event] = []
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(scaled(8)) { w.p.confirmEnabled })
    w.p.closeWindow()
    #expect(await pumpUntil(3) { events == [.macFailed(OnboardingCopy.macClosed)] }, "\(events)")
    live.cancel()
    #expect(await pumpUntil(5) { !w.p.isRunning })
  }

  /// Its own restart ends the old try first: that is not the owner closing anything.
  @Test func theRestartInsideStartIsNotTakenForAClose() async throws {
    let w = try await macWorld()
    defer { try? FileManager.default.removeItem(atPath: w.dir); w.relay.stop() }
    let live = LiveMacPairing(config: { w.cfg }, web: w.web, controller: w.p)
    var events: [OnboardingFlow.Event] = []
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(scaled(8)) { w.p.confirmEnabled })
    live.start()  // Try again while a try is up
    #expect(await pumpUntil(scaled(10)) { w.p.confirmEnabled && w.p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]) })
    #expect(events.isEmpty, "\(events)")
    live.cancel()
    #expect(await pumpUntil(5) { !w.p.isRunning })
  }

  /// A try nobody answers ends by itself after the words' time and a margin.
  @Test func aThisMacTryNobodyAnswersEndsByItsOwnBound() async throws {
    let w = try await macWorld()
    defer { try? FileManager.default.removeItem(atPath: w.dir); w.relay.stop() }
    let live = LiveMacPairing(config: { w.cfg }, web: w.web, controller: w.p)
    live.overallBound = 1.0
    var events: [OnboardingFlow.Event] = []
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(scaled(8)) { w.p.confirmEnabled })
    #expect(await pumpUntil(4) { events == [.macFailed(OnboardingCopy.macFailed)] }, "\(events)")
    #expect(await pumpUntil(5) { !w.p.isRunning })
  }

  /// The page is already signed in (it said so before setup got here): nothing to connect.
  @Test func aChatWindowThatIsAlreadySignedInIsPairedAtOnce() async throws {
    let w = try await macWorld(signedIn: true)
    defer { try? FileManager.default.removeItem(atPath: w.dir); w.relay.stop() }
    #expect(await pumpUntil(4) { w.web.signedIn })
    let live = LiveMacPairing(config: { w.cfg }, web: w.web, controller: w.p)
    var events: [OnboardingFlow.Event] = []
    live.onEvent = { events.append($0) }
    live.start()
    #expect(events == [.macPaired])
    #expect(!w.p.isRunning)
  }

  @Test func theOwnersNoOnTheFourWordsEndsThisMacAsFailedAndConnectsNothing() async throws {
    let dir = try scratch()
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let relay = try FakeRelay { _ in
      .init(body: "<script>window.talosNative={receive:function(j){}};\(talosPost)({type:'ready',shell_api:1,features:[],signed_in:false})</script>")
    }
    defer { relay.stop() }
    let web = WebController()
    web.openExternal = { _ in }
    web.configure(relay: relay.relay)
    web.prepare()
    #expect(await pumpUntil(4) { web.pageReady })
    writeScript(dir + "/talos-app", """
      #!/bin/bash
      echo 'Open this link on the device you want to add (it works once, for 10 minutes):'
      echo '\(relay.origin)/enroll#0123456789ABCDEFGHJKMNPQRS'
      sleep 0.2
      printf 'Pin "Mac app" [aardvark adroitness absurd adviser]? [y/N] '
      sleep 30
      """)
    var cfg = DesktopConfig.defaults
    cfg.talosAppCommand = [dir + "/talos-app"]
    let p = PairingController.shared
    p.readDelay = 0.05
    p.pinWait = PairingSession.defaultPinWait
    p.exitGrace = 15
    p.writeOverride = nil
    p.front = { _ in }
    let live = LiveMacPairing(config: { cfg }, web: web, controller: p)
    var events: [OnboardingFlow.Event] = []
    live.onEvent = { events.append($0) }
    live.start()
    #expect(await pumpUntil(scaled(8)) { p.confirmEnabled })
    #expect(events.isEmpty, "the words are up: nothing is decided yet")
    p.mismatch()
    #expect(await pumpUntil(3) { events == [.macFailed(OnboardingCopy.macFailed)] })
    live.cancel()
    #expect(await pumpUntil(5) { !p.isRunning })
  }
  // MARK: R1-3 the bound follows a restart

  /// A page Start again during setup's try makes new words; the try's limit starts over with them. The limit is read through its seam
  /// (`boundArms`): how long the words take to come up varies with the machine's load, so no test races a clock against them.
  @Test func aRestartDuringSetupsTryGivesTheNewWordsTheirOwnTime() async throws {
    let w = try await macWorld()
    defer { try? FileManager.default.removeItem(atPath: w.dir); w.relay.stop() }
    let live = LiveMacPairing(config: { w.cfg }, web: w.web, controller: w.p)
    live.overallBound = 600  // long: nothing here waits for it
    var events: [OnboardingFlow.Event] = []
    live.onEvent = { events.append($0) }
    live.start()
    let armed = live.boundArms
    #expect(armed >= 1, "the limit starts with the try")
    #expect(await pumpUntil(scaled(8)) { w.p.confirmEnabled })
    #expect(live.boundArms == armed, "nothing re-arms it by itself")
    w.p.restart(config: w.cfg, web: w.web)  // what the page's Start again does
    #expect(live.boundArms == armed + 1, "the restart left the old limit running against the new words")
    #expect(await pumpUntil(scaled(10)) { w.p.confirmEnabled && w.p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]) })
    #expect(events.isEmpty, "\(events)")
    live.cancel()
    #expect(await pumpUntil(scaled(5)) { !w.p.isRunning })
  }

  // MARK: R1-4 the page's Start again through the real wiring

  func runs(_ dir: String) -> Int { ((try? String(contentsOfFile: dir + "/runs", encoding: .utf8)) ?? "").split(separator: "\n").count }

  func postRestart(_ w: (dir: String, relay: FakeRelay, web: WebController, cfg: DesktopConfig, p: PairingController), setup: Bool = false) {
    NewPairCodeRoute.asked = {
      SignInAction.restart(controller: w.p, config: w.cfg, web: w.web, setupMacActive: setup, wire: {})
    }
    w.web.nativeMessage(.newPairCode)
  }

  @Test func aPageStartAgainDuringAPhoneTryEndsNothing() async throws {
    let w = try await macWorld(deviceName: "Phone")
    defer { NewPairCodeRoute.asked = nil; try? FileManager.default.removeItem(atPath: w.dir); w.relay.stop() }
    w.p.start(config: w.cfg, web: w.web, purpose: .phone)
    #expect(await pumpUntil(scaled(8)) { w.p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]) })
    postRestart(w)
    await pump(1.5)
    #expect(w.p.isRunning && w.p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]), "the phone's words were ended")
    #expect(w.p.purpose == .phone && !w.p.restartPending && runs(w.dir) == 1, "a second enroll was started")
    w.p.cancel()
    #expect(await pumpUntil(5) { !w.p.isRunning })
  }

  @Test func aPageStartAgainWhileTheOwnerReadsTheWordsLeavesThemUp() async throws {
    let w = try await macWorld()
    defer { NewPairCodeRoute.asked = nil; try? FileManager.default.removeItem(atPath: w.dir); w.relay.stop() }
    w.p.start(config: w.cfg, web: w.web)
    #expect(await pumpUntil(scaled(8)) { w.p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]) })
    postRestart(w)
    await pump(1.5)
    #expect(w.p.isRunning && w.p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]), "the words being read were rotated")
    #expect(runs(w.dir) == 1, "the words were rotated: a second enroll ran")
    w.p.cancel()
    #expect(await pumpUntil(5) { !w.p.isRunning })
  }

  /// A closed setup window does not keep the step's right to the page's Start again.
  @Test func aClosedSetupWindowGivesUpTheStepsRightToThePagesStartAgain() async throws {
    var d = OnboardingCoordinator.Deps(pairing: FakePairing())
    let mac = FakeMacPairing()
    d.macPairing = mac
    d.thisMacPinned = { false }
    d.provision = { _, _, _ in .ok }
    d.checkSignIn = { .init(claude: nil, env: [:], signedIn: true) }
    d.readFacts = { .fake() }
    d.hasRelay = { true }
    d.home = (TestTemp.base as NSString).appendingPathComponent("talos-ob-test-\(UUID().uuidString.prefix(8))")
    d.readyHold = 0.05
    let co = OnboardingCoordinator(deps: d)
    pressStartWhenLit(co)
    co.windowOpened()
    co.send(.getStarted)
    #expect(await pumpUntil(4) { co.flow.step == .thisMac })
    #expect(co.pageRestartBelongsToSetup)
    co.windowClosed()
    #expect(co.flow.step == .thisMac, "the step stays so Try again is there when it opens again")
    #expect(!co.pageRestartBelongsToSetup, "closed: the page's Start again no longer belongs to setup")
    co.windowOpened()
    #expect(!co.pageRestartBelongsToSetup, "reopened on a failed try: nothing is working to rotate")
    co.actions.macTryAgain()
    #expect(co.pageRestartBelongsToSetup)
  }
}
