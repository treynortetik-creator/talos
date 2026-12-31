import AppKit
import Combine
import Foundation
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// The setup's wiring to the app's real machinery. Nothing here decides anything the flow or the machinery does not: it maps their
/// states to the flow's events.
@MainActor
enum OnboardingLive {
  /// The three closures that decide what happens to an earlier install's relay files (`OldRelayLeftovers`). Nothing here runs at launch:
  /// `freshSetup` and `oldRelayPlan` only look, and `setAsideOldRelay` is run by the owner's press of "Continue without an invite".
  static func wireOldRelay(
    _ deps: inout OnboardingCoordinator.Deps, userHome: String, talosHome: @escaping () -> String, configPath: String,
    now: @escaping () -> Date = { Date() }, dropRelay: @escaping () -> Void
  ) {
    deps.localOnlyChosen = { OnboardingMarker.isLocalOnly(home: userHome) }
    deps.rememberLocalOnly = { OnboardingMarker.setLocalOnly($0, home: userHome) }
    deps.freshSetup = { !OldRelayLeftovers.present(configPath) && !OnboardingMarker.isPending(home: userHome) }
    func existed() -> Bool { OldRelayLeftovers.desktopJsonExisted(configPath: configPath) }
    deps.oldRelayPlan = {
      OldRelayLeftovers.currentPlan(home: talosHome(), userHome: userHome, hasDesktopJson: existed(), now: now())
    }
    deps.setAsideOldRelay = { shown in
      let out = OldRelayLeftovers.setAside(
        home: talosHome(), userHome: userHome, hasDesktopJson: existed(), expected: shown, now: now())
      if case .moved = out { dropRelay() }
      return out
    }
  }

  /// How much the agent asks is kept from the press of Get started and stands after a quit. Once the folder is ready `desktop.json` has it,
  /// and is read first: Settings may have changed it since. Pressing Get started never replaces a custom setting from Advanced.
  static func wirePermissionMode(
    _ deps: inout OnboardingCoordinator.Deps, userHome: String, model: SupervisorController, use: @escaping (PermissionMode) -> Void
  ) {
    var shown = PermissionMode.auto
    deps.savedPermissionMode = {
      var saved = OnboardingMarker.permissionMode(home: userHome)
      if model.configured, case .mode(let m) = PermissionModeSetting.read(model.configNow.args) { saved = m }
      shown = saved ?? .auto
      return saved
    }
    deps.choosePermissionMode = { mode in
      OnboardingMarker.setPermissionMode(mode, home: userHome)
      use(mode)
      if mode != shown, model.configured {
        model.setPermissionMode(mode, restart: true)
      }
      shown = mode
    }
  }

  static func coordinator(model: SupervisorController, agent: AgentFolderFlow, web: WebController = .shared) -> OnboardingCoordinator {
    let home = NSHomeDirectory()
    agent.holdStart = true
    // the pairing screens ask the supervisor whether Talos runs (the "Talos isn't running" block), as the menu's do
    SignInAction.wire(model: model)
    var deps = OnboardingCoordinator.Deps(pairing: LivePhonePairing(config: { model.supervisor.currentConfig() }, web: web))
    deps.macPairing = LiveMacPairing(config: { model.supervisor.currentConfig() }, web: web)
    deps.thisMacPinned = { web.signedIn }
    deps.ownWindow = LiveOwnWindow(config: { model.supervisor.currentConfig() }, web: web)
    deps.home = home
    wirePermissionMode(&deps, userHome: home, model: model) { agent.firstRunPermissionMode = $0 }
    deps.provision = { progress, tools, ignoreSpace in
      await provision(agent: agent, progress: progress, tools: tools, ignoreSpace: ignoreSpace, schedulerNote: { model.notice = $0 })
    }
    // Apple's own install, on a build that needs it, keeps the page to itself
    deps.loadsTogether = { !needsAppleTools }
    deps.getClaude = { await agent.getClaude() }
    deps.onClaudeLoad = { agent.claudeLoads.listen($0) }
    deps.isOnline = { await Reachability.githubAnswers() }
    deps.hasInternet = { await Reachability.anyAnswers() }
    deps.log = { DesktopLog.setup($0) }
    deps.updateFolder = { dir in
      guard await agent.updateFolder(dir: dir) else { return failure(agent.step) }
      return .ok
    }
    deps.pickFolder = {
      guard let chosen = FolderPicker.choose(startingAt: agent.path) else { return false }
      agent.path = chosen
      return true
    }
    deps.useFoundCopy = { agent.acceptShown() ? nil : failure(agent.step) }
    deps.getFreshCopy = { agent.getFreshCopy() }
    // there is no Talos window yet to report from: a sheet says what to send and where it is
    deps.reportBug = { SetupReportSheet.present(talosWindow: web.hasRelay, openTalos: { web.show() }) }
    deps.checkSignIn = { await signInCheck(model: model) }
    deps.readFacts = { await readFacts(model: model) }
    deps.installClaude = { await installClaude(model: model) }
    deps.listPastChats = { await pastChats(model: model, ["list", "--json"]).flatMap(PastChat.parseList) }
    deps.addPastChats = { ids in await pastChats(model: model, ["add"] + ids).flatMap(PastChatsAdded.parse) }
    // read when asked: desktop.json can change while setup is open
    deps.isSdkRuntime = {
      isSdkRuntime(
        desktop: FileManager.default.contents(atPath: SupervisorController.configPath),
        bridgeConfig: FileManager.default.contents(atPath: model.workersHome + "/config.json"))
    }
    deps.appleApps = LiveApps()
    deps.askAppleAgain = { _ = ProcessRunner.run(["/usr/bin/xcode-select", "--install"], timeout: 15) }
    deps.hasRelay = { web.hasRelay }
    deps.chooseCopy = { AgentRestoreRunner.choose() }
    deps.loadRestored = { RestoredAgent.load(home: home) }
    deps.saveRestored = { $0.save(home: home) }
    deps.useRestored = { back in
      agent.restored = back
      agent.path = back.agent
      // the settings that made this Mac look set up before are aside: the rest of setup is a new Mac's
      if back.put_aside?.isEmpty == false, !model.configured { model.newInstall = true }
    }
    deps.config = { model.configNow }
    wireOldRelay(
      &deps, userHome: home, talosHome: { model.workersHome }, configPath: SupervisorController.configPath,
      dropRelay: { web.configure(relayUrl: "", configEnv: model.supervisor.currentConfig().env) })
    let mark = StartMark()
    deps.startTalos = { needsServer in await startTalos(model: model, needsServer: needsServer, mark: mark) }
    deps.stopTalos = { await stopTalos(model: model) }
    deps.startNeedsSignIn = { mark.signedOut(FileManager.default.contents(atPath: model.workersHome + "/" + SdkMainStop.statusFile)) }
    deps.replaceHelper = { await model.retrySuperviseAgent() }
    deps.copyDetails = { reason, step in copyDetails(reason: reason, step: step, talosHome: model.workersHome) }
    deps.configured = { model.configured }
    deps.loadResume = { SetupResume.load(home: home) }
    deps.saveResume = { $0.save(home: home) }
    deps.activity = .shared
    deps.join = JoinLive.deps(model: model, configureWeb: { web.configure(relayUrl: $0, configEnv: $1) })
    deps.restartAgent = { model.restartToApply() }
    deps.forgetWindowRelay = { if !web.onOwnServer, !PhoneServerModel.shared.moved { web.forgetRelayForNow() } }
    deps.startOwnServer = { await OwnServerHost.shared.startForSetup(model: model) }
    deps.ownWindowConnected = { await OwnServerHost.shared.windowConnected(model: model) }
    deps.showTalos = { web.show() }
    deps.showSetup = {
      guard case .window(let n) = PressWindows.place(of: .setup), let window = NSApp.window(withWindowNumber: n) else { return }
      NSApp.activate(ignoringOtherApps: true)
      window.makeKeyAndOrderFront(nil)
    }
    // the hello is asked of the bridge, never typed into a chat: pending until the bridge has taken it (HelloDelivery)
    deps.requestHello = { phone in
      HelloDelivery.save(HelloDelivery.Pending(phoneConnected: phone), home: home)
      HelloDeliveryTimer.shared.start(model: model)
    }
    deps.askAboutPhone = { PhoneQuestion.ask() }
    return OnboardingCoordinator(deps: deps)
  }

  /// Starts the agent (unless it already runs) and waits for the supervisor's own word: running, and with a server the bridge connected to it
  /// (`status.json`). nil: up. Otherwise the plain reason.
  static func startTalos(
    model: SupervisorController, needsServer: Bool, bound: TimeInterval = AgentStartWait.bound, interval: TimeInterval = 0.5,
    mark: StartMark = StartMark()
  ) async -> String? {
    let sup = model.supervisor
    mark.begin(status: FileManager.default.contents(atPath: model.workersHome + "/" + supervisorStatusFile))
    // #1393: Start again asks the helper's install again first (the `--app` install replaces an older kit's helper), so a refusal from the
    // launch-time ask does not outlive the conflict. A refusal that remains does not stop the start: the app's own supervisor can still run Main.
    // The owner's press is taken before that ask and carried through it (#1393 R1-3).
    return await SuperviseAgentHost.shared.startAfterHelper(retry: { _ = await model.retrySuperviseAgent() }) { carry in
      await waitForStart(
        phase: { sup.status.phase }, unreachable: { sup.status.agentUnreachable },
        begin: { carry.begin { model.beginSession(model) } }, whyNot: { model.notice },
        statusData: { FileManager.default.contents(atPath: model.workersHome + "/status.json") },
        needsServer: needsServer, bound: bound, interval: interval,
        // read from the supervisor's own status (it re-reads desktop.json at every start and every few seconds), never held from launch
        mainOnSdk: { sup.status.mainRuntime == .sdk }, sdkUp: { sup.status.sdkMainUp },
        supervisorStatus: { FileManager.default.contents(atPath: model.workersHome + "/" + supervisorStatusFile) },
        refused: { model.sdkStartRefusal },
        sealFacts: {
          .init(
            seal: FileManager.default.contents(atPath: SdkHostFacts.sealPath(talosHome: model.workersHome)),
            why: FileManager.default.contents(atPath: SdkHostFacts.whyPath(talosHome: model.workersHome, key: SdkHostFacts.whySealKey)).flatMap { String(data: $0, encoding: .utf8) })
        },
        helperLine: { SuperviseAgent.plainProblemLine(SuperviseAgentHost.shared.lastProblem) })
    }
  }

  /// Stop, pressed while Talos starts: the same Stop as "My agent now"'s. A helper that is only just coming up does not take it at once, so it
  /// is asked again for as long as a start on its way to it is. false: it was never taken.
  static func stopTalos(model: SupervisorController, tries: Int = 30, gap: TimeInterval = 1) async -> Bool {
    let place = model.agentPlace
    if place.stopsWindow { model.stop() }
    guard place.stopsHelper else { return true }
    let host = SuperviseAgentHost.shared
    let config = model.configNow
    let home = SupervisorController.talosHome(cfg: config, env: model.launchEnv)
    for _ in 0..<tries {
      if !host.stopping {
        let ok = await withCheckedContinuation { done in host.stopSdkMain(config: config, home: home) { done.resume(returning: $0) } }
        if ok { return true }
      }
      try? await Task.sleep(nanoseconds: UInt64(gap * 1_000_000_000))
    }
    return false
  }

  /// What a start of the setup notes when it begins, so its failure can be read as its own: when it began and the launch the helper's status
  /// named then. A sign-in wanted by the status counts for this start only when a launch after this mark wrote it (#1432 R1-1).
  final class StartMark {
    private(set) var began: Date?
    private(set) var oldStartId: String?
    func begin(status: Data?, at: Date = Date()) {
      began = at
      oldStartId = SdkMainStop.anyStartId(of: status)
    }
    func signedOut(_ status: Data?) -> Bool {
      SdkMainStop.signedOut(status, notBefore: began, ignoringStartId: oldStartId)
    }
  }

  /// The supervisor's own status file in the talos home (the bridge's supervisor writes it): where a start that failed on the SDK says so.
  static let supervisorStatusFile = "supervisor-status.json"

  /// The wait itself, on closures so a test drives it. A start that arrives while the agent is still stopping is dropped by the supervisor:
  /// when the phase then settles with no reason, the start is asked for once more. A status from a bridge that began before our start
  /// does not count.
  /// With Main on the SDK (`mainOnSdk`) no pane ever runs and the phase stays idle: the agent counts as running when the SDK host says Main
  /// is up (`sdkUp`), and as starting until then. The supervisor is still asked to start once, since that is what settles it on the SDK.
  static func waitForStart(
    phase: () -> Supervisor.Phase, unreachable: () -> Bool, begin: () -> Bool, whyNot: () -> String, statusData: () -> Data?,
    needsServer: Bool, bound: TimeInterval, interval: TimeInterval, grace: TimeInterval = 3, now: () -> Date = Date.init,
    mainOnSdk: () -> Bool = { false }, sdkUp: () -> Bool = { false }, supervisorStatus: () -> Data? = { nil },
    refused: () -> String? = { nil }, sealFacts: () -> SdkMainHold.SealFacts = { .init(seal: nil, why: nil) },
    helperLine: () -> String? = { nil }
  ) async -> String? {
    let began = now()
    var notBefore: Date?
    // The supervisor restamps `updated` at every republish of the same status, so a stop from an earlier try could read as new: it is told
    // apart by its start id (one per launch), the one a stop on file named when this wait began (only a stop: a start still running then is
    // the one this wait follows, and its own failure must end the wait).
    let oldStartId = SdkMainStop.startId(of: supervisorStatus())
    let first = phase()
    // The supervisor's start is queued, so right after `begin()` the phase still reads what it read before (a failure from the last try).
    // A not-running reason counts only once the phase has moved off that pre-start value, or once `grace` has passed: a start that fails
    // again the same way before it ever reads `.starting` writes an equal phase, and the owner must not wait out the bound for it.
    let upAlready = first.pairingState == .running || (mainOnSdk() && sdkUp())
    var left = upAlready
    let startedWhileStopping = first == .stopping
    if !upAlready {
      guard begin() else { let n = whyNot(); return n.isEmpty ? OnboardingCopy.startNotStarted : n }
      notBefore = began
    }
    var retried = false
    var bridge = AgentStartWait.BridgeRead.unread
    while !Task.isCancelled {
      let p = phase()
      if p != first { left = true }
      var agent = p.pairingState
      if mainOnSdk() {
        if !sdkUp(), let stop = SdkMainStop.read(supervisorStatus(), notBefore: notBefore, ignoringStartId: oldStartId) { return stop.sentence }
        // a start the bridge holds for a reason that waiting will not change (the app's seal) says so now, not "taking too long" at the bound; it counts even when it was already on file when this wait began, but only while the app itself says the seal is bad now (a stale note after the app reopened does not)
        if !sdkUp(), let hold = SdkMainHold.read(supervisorStatus(), facts: sealFacts(), now: now()) { return hold.sentence }
        // a reason the supervisor gave (an invalid runtime, say) still ends the wait; otherwise the host's word is the only one that counts
        var gaveReason = false
        if case .notRunning(let why) = agent, why != nil { gaveReason = true }
        if !gaveReason { agent = sdkUp() ? .running : .starting }
      }
      // a start the helper could not take (no helper, talos-app missing, the owner's stop) ends the wait now, in the notice's own words
      if !(mainOnSdk() && sdkUp()), let why = refused() { return why }
      bridge = AgentStartWait.bridgeRead(statusData(), now: now(), notBefore: notBefore)
      switch AgentStartWait.verdict(agent: agent, bridgeOnline: bridge == .healthy, needsServer: needsServer) {
      case .up: return nil
      case .failed(let why): if left || now().timeIntervalSince(began) >= grace { return why }
      case .waiting: break
      }
      if startedWhileStopping, !retried, agent == .notRunning(reason: nil), p != .stopping {
        retried = true
        notBefore = now()
        guard begin() else { let n = whyNot(); return n.isEmpty ? OnboardingCopy.startNotStarted : n }
      }
      if now().timeIntervalSince(began) >= bound {
        return AgentStartWait.timeoutReason(agent: agent, needsServer: needsServer, bridge: bridge, unreachable: unreachable(), helperLine: helperLine())
      }
      try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
    }
    return OnboardingCopy.startClosed
  }

  /// "Copy details" from a screen that failed: a redacted block (version, step, the sentence on screen; home folder as ~, no user name) goes
  /// on the pasteboard. A failed start adds what the supervisor wrote (`startDetails`), "Connect this Mac" the app's last logged causes.
  /// Nothing is opened and nothing is sent.
  static func copyDetails(
    reason: String?, step: String, version: String = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown",
    home: String = NSHomeDirectory(), user: String = NSUserName(), pasteboard: NSPasteboard = .general, talosHome: String? = nil
  ) {
    var extra: [String] = []
    if step == OnboardingCopy.startTitle { extra = talosHome.map(startDetails) ?? [] }
    if step == OnboardingCopy.macTitle { extra = PlainFailure.recent(["own window", "pairing", "window"]) }
    SignInAction.copy(DetailsBlock.block(step: step, reason: reason, version: version, home: home, user: user, extra: extra), to: pasteboard)
  }

  /// What a failed start adds to the copied details, short: the supervisor's stop reason, its note and refusal stage (`supervisor-status.json`),
  /// and the last error line of the home's `bridge.log` (its last 64 KB).
  static func startDetails(talosHome: String) -> [String] {
    var lines: [String] = []
    if let stop = SdkMainStop.read(FileManager.default.contents(atPath: talosHome + "/" + supervisorStatusFile), reasons: ["start_failed", "crash_loop", "user", "model_changed"]) {
      lines.append("Supervisor stop: \(stop.reason)")
      if let note = stop.note { lines.append("Supervisor note: \(note)") }
      if let stage = stop.stage { lines.append("Stage: \(stage)") }
    }
    if let tail = tailOfFile(talosHome + "/" + BridgeLogTail.file, bytes: 65_536), let err = BridgeLogTail.lastError(tail) { lines.append(BridgeLogTail.detailLine(err)) }
    return lines
  }

  private static func tailOfFile(_ path: String, bytes: Int) -> Data? {
    guard let h = FileHandle(forReadingAtPath: path) else { return nil }
    defer { try? h.close() }
    guard let size = try? h.seekToEnd() else { return nil }
    try? h.seek(toOffset: size > UInt64(bytes) ? size - UInt64(bytes) : 0)
    return try? h.readToEnd()
  }

  /// How this build gets Talos's code needs Apple's developer tools.
  static var needsAppleTools: Bool {
    SourceRoute.decide(expectedSourceSHA256: Bundle.main.object(forInfoDictionaryKey: "TalosSourceSHA256") as? String, safeGit: nil).needsDeveloperTools
  }

  /// Talos's code and tools, then the agent's folder (its one installer run adds the scheduler too). Each step is the existing one; this reports how far it is.
  static func provision(
    agent: AgentFolderFlow, progress: @escaping @Sendable (Int) -> Void, tools: @escaping @Sendable (OnboardingCoordinator.ToolsSignal) -> Void,
    ignoreSpace: Bool = false, schedulerNote: @MainActor (String) -> Void
  ) async -> ProvisionOutcome {
    // Apple's installer refuses when the Mac is short of room (it asked for 19.18 GB on macOS 26, less on 15): ask the owner to make room BEFORE
    // triggering it, never after it has put its own error on screen
    // (only the git route installs them: the release's tarball route, which a shipped app has, never triggers Apple's installer)
    if !ignoreSpace, needsAppleTools, !CloneProvisioner.commandLineToolsInstalled(),
      let have = ToolsSpace.shortfall(available: ToolsSpace.availableBytes(home: NSHomeDirectory()))
    {
      return .needSpace(have: have)
    }
    // the app's own python is not ready (after waiting for it) and there is no Apple python to fall back on: said here, and Retry runs the copy again
    if let live = BundledPython.live, let held = await live.holdAfterWaiting(cltInstalled: CloneProvisioner.commandLineToolsInstalled()) {
      live.retry()
      return .stopped(.python(log: held))
    }
    let ok = await agent.ensureCheckout { step, state in
      progress(ProvisionProgress.percent(step: step, state: state))
      guard step == .developerTools else { return }
      switch state {
      case .waiting: tools(.asking)
      case .done: tools(.done)
      default: break
      }
    }
    guard ok else { return failure(agent.step) }
    progress(ProvisionProgress.agentFolder.0)
    guard await agent.ensureAgentFolder() else { return failure(agent.step) }
    progress(ProvisionProgress.agentFolder.1)
    if let why = agent.schedulerNote { schedulerNote(why) }
    progress(100)
    return .ok
  }

  /// A failed step as the flow reports it: Apple's tools as before, everything else as a `SetupFailure` with its own words (the raw
  /// message is its `log`).
  static func failure(_ step: AgentFolderFlow.Step) -> ProvisionOutcome {
    switch step {
    case .provisionFailed(let lines, let message):
      let onTools = lines.contains { l in
        guard l.step == .developerTools, case .failed = l.state else { return false }
        return true
      }
      if onTools { return .failed(message: message, onTools: true) }
      let failed = lines.first { if case .failed = $0.state { return true } else { return false } }?.step.rawValue
      return .stopped(SetupFailure.fromProvisionStep(failed, log: message))
    case .stopped(let failure): return .stopped(failure)
    case .failed(let message): return .stopped(.needsChoice(log: message))
    case .confirmClone(let clone, _): return .stopped(.copyFound(dir: OnboardingCoordinator.shownPath(clone, userHome: NSHomeDirectory())))
    default: return .stopped(.needsChoice(log: "setup ended in an unexpected state"))
    }
  }

  /// Whether Main runs on the SDK, by the same rule the supervisor uses (`MainRuntimeChoice`). A file that does not say, or says something
  /// invalid, is the terminal path: nothing starts on the SDK by guess.
  static func isSdkRuntime(desktop: Data?, bridgeConfig: Data?) -> Bool {
    MainRuntimeChoice.read(desktop: desktop, bridgeConfig: bridgeConfig).runtime == .sdk
  }

  /// `talos-app ready --json`, read and parsed off the main thread. nil: the command was not found, did not finish, or said something else.
  static func readFacts(model: SupervisorController) async -> ReadyFacts? {
    let config = model.configNow
    return await Task.detached {
      guard let r = TalosAppCLI.resolve(config: config), let out = TalosAppCLI.run(r, ["ready", "--json"], timeout: 60), out.status == 0 else { return nil }
      // the command prints one JSON object; the pty may add a carriage return and, rarely, a notice line before it
      guard let start = out.text.firstIndex(of: "{") else { return nil }
      return ReadyFacts.parse(Data(out.text[start...].utf8))
    }.value
  }

  /// `talos-app chats ...`: its one JSON object, or nil when it did not run or refused.
  static func pastChats(model: SupervisorController, _ args: [String]) async -> Data? {
    let config = model.configNow
    return await Task.detached { () -> Data? in
      guard let r = TalosAppCLI.resolve(config: config), let out = TalosAppCLI.run(r, ["chats"] + args, timeout: 300), out.status == 0,
        let start = out.text.firstIndex(of: "{")
      else { return nil }
      return Data(out.text[start...].utf8)
    }.value
  }

  /// `talos-app claude install`: the one command behind the Install Claude button. true when it exited 0 (done, or already there).
  static func installClaude(model: SupervisorController) async -> Bool {
    let config = model.configNow
    return await Task.detached {
      guard let r = TalosAppCLI.resolve(config: config), case .finished(0, _) = SetupChildren.shared.runPty(r.command + ["claude", "install"], env: r.env, timeout: 660) else { return false }
      return true
    }.value
  }

  static func signInCheck(model: SupervisorController) async -> OnboardingCoordinator.SignInCheck {
    let config = model.supervisor.currentConfig()
    let home = NSHomeDirectory()
    return await Task.detached {
      let env = LoginShellEnv.build(shellEnv: LiveSystem().loginShellEnv() ?? [:], overrides: config.env)
      let found = PrereqProbe.probe(env: env, claudeName: config.claudePath == "auto" ? "claude" : config.claudePath, home: home)
      guard let claude = found.claude else { return .init(claude: nil, env: env, signedIn: nil) }
      switch ClaudeSignIn.check(claude: claude.path, env: env) {
      case .signedIn: return .init(claude: claude.path, env: env, signedIn: true)
      case .notSignedIn: return .init(claude: claude.path, env: env, signedIn: false)
      case .unknown: return .init(claude: claude.path, env: env, signedIn: nil)
      }
    }.value
  }
}

/// Apple's installer helper, found and raised through the system's own running-app list. Talos yields the front to it first (macOS 14
/// and later let an app that is not frontmost raise another only when the front app cooperates); `activate` also opens the helper's
/// bundle again, which raises a window that is behind another app's even where a plain activate is not allowed to take the front.
struct LiveApps: AppActivating {
  func isRunning(bundleID: String) -> Bool { !NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).isEmpty }

  func yieldActivation(toBundleID id: String) {
    // the two main-queue blocks (this one, then `activate`'s) run in the order they were asked
    DispatchQueue.main.async { NSApp.yieldActivation(toApplicationWithBundleIdentifier: id) }
  }

  func activate(bundleID: String) -> Bool {
    guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first else { return false }
    DispatchQueue.main.async {
      app.activate(options: [.activateAllWindows])
      if let url = app.bundleURL { NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, _ in } }
    }
    return true
  }

  var frontmostBundleId: String? { NSWorkspace.shared.frontmostApplication?.bundleIdentifier }
}

/// Whether the internet answers: one quick request to GitHub (where Talos downloads from). Any HTTP reply of the
/// site itself, even an error page, means the network is up. No connection, a timeout or a failed lookup mean offline, and so does a
/// network's own login page (a hotel's): it answers with a certificate that is not the site's, or sends the request to another host.
enum Reachability {
  static func githubAnswers() async -> Bool { await answers("https://github.com") }

  /// GitHub, Claude's server or its sign-in page: a network that blocks some of them still has internet. The first answer is enough.
  static func anyAnswers() async -> Bool {
    await withTaskGroup(of: Bool.self) { group in
      for site in ["https://github.com", "https://api.anthropic.com", "https://claude.ai"] { group.addTask { await answers(site) } }
      defer { group.cancelAll() }
      return await group.contains(true)
    }
  }

  private static func answers(_ site: String, timeout: TimeInterval = 6) async -> Bool {
    guard let url = URL(string: site) else { return true }
    var r = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: timeout)
    r.httpMethod = "HEAD"
    do {
      let (_, reply) = try await URLSession(configuration: .ephemeral).data(for: r)
      guard let asked = url.host, let host = reply.url?.host else { return true }
      return host == asked || host.hasSuffix("." + asked)
    } catch {
      return !isOffline(error)
    }
  }

  static func isOffline(_ error: Error) -> Bool {
    let code = (error as? URLError)?.code
    return [
      .notConnectedToInternet, .networkConnectionLost, .timedOut, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
      .internationalRoamingOff, .dataNotAllowed,
      // a login page in between; the last one is a redirect to a page without https
      .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasUnknownRoot, .serverCertificateHasBadDate,
      .serverCertificateNotYetValid, .appTransportSecurityRequiresSecureConnection,
    ].contains { $0 == code }
  }
}

/// The phone step on the real `PairingController`: the same `talos-app enroll` run as the Mac's own sign-in, named "Phone", with the
/// code shown only as the QR and the four words answered on the setup screen. The controller keeps every safety rule (the click must be
/// the owner's real one, once, after the read delay, never after the question was withdrawn).
@MainActor
final class LivePhonePairing: PhonePairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  private let config: () -> DesktopConfig
  private let web: WebController
  private let controller: PairingController
  private var bag = Set<AnyCancellable>()
  private var starting: Task<Void, Never>?

  init(config: @escaping () -> DesktopConfig, web: WebController, controller: PairingController = .shared) {
    self.config = config
    self.web = web
    self.controller = controller
    controller.$link.removeDuplicates().compactMap { $0 }.sink { [weak self] l in self?.onEvent?(.pairLink(l)) }.store(in: &bag)
    controller.$expiresAt.removeDuplicates().sink { [weak self] at in
      guard let self, at != nil || self.controller.renewing else { return }  // a code taken away for good is told by the phase
      self.onEvent?(.pairExpires(at))
    }.store(in: &bag)
    controller.$phase.sink { [weak self] p in self?.phaseChanged(p) }.store(in: &bag)  // every set, so a second failure is told again
    controller.$confirmedExit.compactMap { $0 }.sink { [weak self] code in
      guard let self, self.controller.purpose == .phone else { return }
      let connected: OnboardingFlow.Event = self.controller.signedInAgain ? .pairSignedInAgain : .pairConnected
      self.onEvent?(code == 0 ? connected : .pairFailed(OnboardingCopy.pairFailed))
    }.store(in: &bag)
  }

  private func phaseChanged(_ p: PairingPhase) {
    guard controller.purpose == .phone else { return }
    switch p {
    case .confirm(let words): onEvent?(.pairWords(words))
    case .blocked(.notRunning), .blocked(.starting): onEvent?(.pairFailed(OnboardingCopy.pairNoAgent))
    case .blocked(.claudeSignedOut): onEvent?(.pairFailed(SignInHelp.signedOutTitle))
    case .blocked: break
    case .failed(let m): onEvent?(.pairFailed(m == OnboardingCopy.pairNotYet ? m : OnboardingCopy.pairFailed))
    default: break
    }
  }

  /// How long the last run's program may take to end before it is ended by force (tests shorten it).
  var endWait: TimeInterval = 5

  func start() {
    starting?.cancel()
    // nothing to connect a phone through: said at once, never a code that cannot come (the setup does not offer this, this is the floor)
    guard web.relay != nil else {
      onEvent?(.pairFailed(OnboardingCopy.pairFailed))
      return
    }
    // Wait for either sign-in to finish. Only a previous phone run can be stopped here.
    starting = Task { [weak self] in
      guard let self else { return }
      var waited: TimeInterval = 0
      while self.controller.isRunning, waited < self.endWait, !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 100_000_000)
        waited += 0.1
      }
      guard !Task.isCancelled else { return }
      if self.controller.purpose == .phone, self.controller.isRunning {
        self.controller.killChild()
        for _ in 0..<20 where self.controller.isRunning { try? await Task.sleep(nanoseconds: 100_000_000) }
        guard !Task.isCancelled else { return }
      }
      if self.controller.purpose == .phone { self.controller.stopWaitingForPhone() }
      // A Mac sign-in may still be waiting for startup. Give setup its retry without disturbing that run.
      guard !OwnWindowGate.active, !self.controller.isBusy else {
        self.onEvent?(.pairFailed(OnboardingCopy.pairFailed))
        return
      }
      self.controller.start(config: self.config(), web: self.web, purpose: .phone)
    }
  }

  func approve(event: NSEvent?, button: NSButton) -> Bool { controller.approve(clickedBy: event, on: button) }
  func decline() { controller.mismatch() }
  func cancel() {
    starting?.cancel()
    if controller.purpose == .phone { controller.cancel() }
  }
}

/// This Mac's own chat window sign-in on the real `PairingController`: the same `talos-app enroll` run as the menu's Connect this Mac. The
/// controller hands the code to the chat window, which shows the four words; the small Talos window answers them with a real click. It is
/// done only when the chat window itself says it is signed in (the device is pinned and the page is up), never on the program's word alone.
@MainActor
final class LiveMacPairing: MacPairing {
  var onEvent: ((OnboardingFlow.Event) -> Void)?
  private let config: () -> DesktopConfig
  private let web: WebController
  private let controller: PairingController
  private var bag = Set<AnyCancellable>()
  /// A try is going and has not ended yet (failures are told only then).
  private var running = false
  /// From the first try until paired or cancelled: a success is taken whenever it comes, even after a failure was told, while the step is on screen.
  private var watching = false
  private var waiting: Task<Void, Never>?
  private var bound: Task<Void, Never>?
  /// How long the chat window has to say it is signed in after the program confirmed (tests shorten it).
  var signedInWait: TimeInterval = 30
  /// The whole try's bound, however it stalls: the words' time plus a margin (set when the try starts; tests shorten it).
  var overallBound: TimeInterval?
  init(config: @escaping () -> DesktopConfig, web: WebController, controller: PairingController = .shared) {
    self.config = config
    self.web = web
    self.controller = controller
    controller.$phase.sink { [weak self] p in self?.phaseChanged(p) }.store(in: &bag)
    controller.$confirmedExit.compactMap { $0 }.sink { [weak self] code in self?.confirmed(exit: code) }.store(in: &bag)
    // the page itself is the proof: signed in, whichever way it got there (this try, the menu's, an earlier one)
    web.$signedIn.removeDuplicates().sink { [weak self] on in if on { self?.paired() } }.store(in: &bag)
  }

  private func phaseChanged(_ p: PairingPhase) {
    guard running, controller.purpose == .thisMac else { return }
    switch p {
    case .failed(let m): fail(OnboardingCopy.macFailed, m)  // every one is a fixed sentence of `PairingController`
    case .mismatch: fail(OnboardingCopy.macFailed, "the words did not match")
    case .blocked(.notRunning): fail(OnboardingCopy.macFailed, "the agent is not running")
    case .blocked(.starting): fail(OnboardingCopy.macFailed, "the agent is still starting")
    case .blocked(.claudeSignedOut): fail(OnboardingCopy.macFailed, "Claude is signed out")
    // the owner closed the small window (its X ends the try); the restart's own end of the old try is not that
    case .idle where !controller.cancellingForRestart: fail(OnboardingCopy.macClosed, "the sign-in window was closed")
    default: break
    }
  }

  private func confirmed(exit code: Int32) {
    guard watching, controller.purpose == .thisMac else { return }
    guard code == 0 else { return fail(OnboardingCopy.macFailed, "program status \(code)") }
    waiting?.cancel()
    waiting = Task { [weak self] in
      guard let self else { return }
      var waited: TimeInterval = 0
      while !self.web.signedIn, waited < self.signedInWait, !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 200_000_000)
        waited += 0.2
      }
      guard !Task.isCancelled, self.watching else { return }
      if self.web.signedIn { return self.paired() }
      self.fail(OnboardingCopy.macNotSignedIn, "the window did not sign in within \(Int(self.signedInWait)) s")
    }
  }

  private func paired() {
    guard watching else { return }
    watching = false
    running = false
    waiting?.cancel()
    bound?.cancel()
    onEvent?(.macPaired)
  }

  /// `cause` goes to the log: fixed words, a status or a number.
  private func fail(_ message: String, _ cause: String) {
    guard running else { return }
    running = false
    waiting?.cancel()
    bound?.cancel()
    PlainFailure.log("pairing", cause)
    onEvent?(.macFailed(message))
  }

  func start() {
    waiting?.cancel()
    bound?.cancel()
    watching = true
    controller.onRestart = { [weak self] in self?.armBound() }
    // the page already says it is signed in: there is nothing to connect, and no code is made
    if web.signedIn { return paired() }
    running = true
    guard web.relay != nil else { return fail(OnboardingCopy.macFailed, "no server address") }
    armBound()
    // a code from an earlier try (or the menu's) is ended first, then a fresh one is made for this window
    controller.restart(config: config(), web: web)
  }

  /// The try's limit starts now. A restart (the page's Start again) makes new words, so it starts over with them.
  private func armBound() {
    guard running else { return }
    bound?.cancel()
    let limit = overallBound ?? (controller.pinWait + 30)
    bound = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(limit * 1_000_000_000))
      guard !Task.isCancelled, let self, self.running else { return }
      self.fail(OnboardingCopy.macFailed, "no answer in \(Int(limit)) s")
      self.controller.cancel()
    }
  }

  func cancel() {
    running = false
    watching = false
    waiting?.cancel()
    bound?.cancel()
    if controller.onRestart != nil { controller.onRestart = nil }
    controller.cancel()
  }
}

/// Asks the bridge for the hello until it has taken it: each few seconds, while the note is pending, `HelloDelivery.tick` writes the request
/// when the agent's connection is up and clears the note once the bridge has read it. Started at the end of setup, and again at every launch
/// (a hello that could not be asked for yet is still pending).
@MainActor
final class HelloDeliveryTimer {
  static let shared = HelloDeliveryTimer()
  private var task: Task<Void, Never>?

  func start(model: SupervisorController, home: String = NSHomeDirectory(), every: TimeInterval = 5) {
    guard HelloDelivery.read(home: home) != nil, task == nil else { return }
    task = Task { [weak self] in
      while !Task.isCancelled {
        let up = FirstStartCheck.state(model.status) == .done
        HelloDelivery.tick(home: home, talosHome: model.workersHome, bridgeUp: up)
        if HelloDelivery.read(home: home) == nil { break }
        try? await Task.sleep(nanoseconds: UInt64(every * 1_000_000_000))
      }
      self?.task = nil
    }
  }
}

/// One setup per app run: the window opening again finds the same download and the same coordinator, never a second one.
@MainActor
enum OnboardingShared {
  private static var coordinator: OnboardingCoordinator?
  /// The setup screens already opened since this launch (in memory: every launch starts again).
  static var openedThisRun = false
  static var appQuitting = false
  static func get(model: SupervisorController) -> OnboardingCoordinator {
    if let c = coordinator { return c }
    let c = OnboardingLive.coordinator(model: model, agent: AgentFolderFlow(model: model))
    coordinator = c
    return c
  }
  static var isActive: Bool { coordinator?.isActive ?? false }
  /// The answer to a quit: only one that goes ahead keeps the setup window's close from counting as the owner's.
  static func quitAnswered(goesAhead: Bool) { appQuitting = goesAhead }
  /// Setup's Connect this Mac step is on screen (the page's Start again belongs to it then).
  static var thisMacStepActive: Bool { coordinator?.pageRestartBelongsToSetup ?? false }
}
