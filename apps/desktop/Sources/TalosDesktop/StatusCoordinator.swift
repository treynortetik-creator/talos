import AppKit
import Combine
import Foundation
import Network
import TalosDesktopCore
import TalosSupervisor

extension ObservableObject {
  /// `@Published` announces every assignment, equal or not. A value that is the same again is not a change.
  @MainActor func setIfChanged<T: Equatable>(_ keyPath: ReferenceWritableKeyPath<Self, T>, to value: T) {
    if self[keyPath: keyPath] != value { self[keyPath: keyPath] = value }
  }
}

/// Gathers the four inputs of `HealthModel` (session, `status.json`, relay `/healthz`, the page's badge) and turns
/// supervisor events into notifications. Read-only: it never signals a process. The bridge's `status.json` writer lands
/// after WP-V6; until then the bridge line says "unknown".
@MainActor
final class StatusCoordinator: ObservableObject {
  static let shared = StatusCoordinator()

  @Published private(set) var summary = HealthModel.summarize(.init(session: .notConfigured))
  /// The SDK threads and their state, from the runner's own file (`sdk-workers.json`), read with the bridge's status; stale when the bridge is down.
  @Published private(set) var sdk = SdkMenu.Snapshot()
  private weak var model: SupervisorController?
  private var timers: [Timer] = []
  private var bag = Set<AnyCancellable>()
  /// The menu's status line reads these two, and `helperStuck`, beside the summary.
  private(set) var bridge: BridgeStatus.Health?
  @Published private(set) var connectedBridgeStart: Date?
  /// The company's network keeps the live bridge off the server: for the page's banner (`tellAgentNow`).
  private(set) var network: NetworkAsk?
  private(set) var relayOK: Bool?
  private var quiet: QuietWindow?
  private var lastPhase: Supervisor.Phase?
  @Published private(set) var agentName = "Talos"
  private var started = false
  /// The companion's feed (spec 2.2): a Core-typed copy of the session, the page badge and the relay, recomputed with the
  /// menu's own inputs. Nothing adds a second poller.
  private(set) var companionInputs = CompanionInputs()
  /// nil until the first `readBridge` has returned: the companion decides nothing about quiet before that.
  private var bridgeRead = false
  private var bridgeWorking = false
  private var threadBackgroundStartedAt: Date?
  /// The helper's published phase (`supervisor-status.json`) is stopped; read with the bridge's status.
  private var helperStopped = false
  /// The helper's published `needsYou` is a current stuck (SDK Main only; the app's own supervisor never sees it).
  private(set) var helperStuck = false
  private(set) var relayChecks = StatusMenuModel.RelayChecks()
  private let path = NWPathMonitor()
  private struct Outage {
    let origin: RelayOrigin
    let start: TimeInterval
    var missingSince: TimeInterval?
    var checkingInternet = false

    func hintDue(at now: TimeInterval) -> Bool {
      now - start >= 600 || now - (missingSince ?? now) >= 120
    }
  }
  private var outage: Outage?
  private var bridgeAllowsOutage = true
  private var sdkDown = StatusMenuModel.DownClock()
  /// Banners dropped inside the quiet window since launch (Morning reports them).
  private(set) var collected = 0
  var onCompanionChange: (() -> Void)?
  /// Tests set the clock.
  var now: () -> Date = { Date() }

  /// The quiet decision for the companion: nil until the bridge has been read, then whether this moment is inside the window.
  var quietNow: Bool? { bridgeRead ? (quiet?.isQuiet(now()) ?? false) : nil }
  var quietWindow: QuietWindow? { quiet }
  /// The companion's inputs with the two clock-dependent values taken now, not at the last recompute: a wake after a long sleep
  /// must not decide Morning on a quiet value from before the lid closed.
  var companionInputsNow: CompanionInputs {
    var i = companionInputs
    i.quiet = quietNow
    i.quietWindow = quiet
    i.collected = collected
    i.viewedThread = WebController.shared.viewedThread
    return i
  }
  /// Tests: stands in for what `readBridge` learns from config.json.
  func setQuietForTest(_ q: QuietWindow?) {
    quiet = q
    bridgeRead = true
  }

  private static var menuBarImages: [String: NSImage] = [:]

  /// Talos's head for the current state, 18 pt with a 1x and a 2x picture. A template image, so macOS tints it for light, dark and
  /// highlighted bars. nil when the app bundle lacks `Resources/menubar` or one of the state's pictures is missing or unreadable (a
  /// broken build; `build-app.sh` refuses to make one), and the menu bar then shows the word "Talos".
  var menuBarImage: NSImage? {
    let name = summary.icon.menuBarAsset
    if let hit = Self.menuBarImages[name] { return hit }
    guard let dir = Bundle.main.resourceURL?.appendingPathComponent("menubar", isDirectory: true) else { return nil }
    let pt = CGFloat(HealthSummary.Icon.menuBarPoints)
    let image = NSImage(size: NSSize(width: pt, height: pt))
    for scale in [1, 2] {
      guard let data = try? Data(contentsOf: dir.appendingPathComponent("\(name)-\(scale)x.png")),
        let rep = NSBitmapImageRep(data: data)
      else { return nil }
      rep.size = image.size
      image.addRepresentation(rep)
    }
    image.isTemplate = true
    image.accessibilityDescription = summary.icon.menuBarLabel  // a backup for the label the menu bar scene sets
    Self.menuBarImages[name] = image
    return image
  }

  func start(model: SupervisorController) {
    guard !started else { return }
    started = true
    self.model = model
    Notifier.shared.start()
    WebController.shared.onNotify = { [weak self] title, body, navigate, tag in
      self?.webNotify(title: title, body: body, navigate: navigate, tag: tag)
    }
    // No removeDuplicates: `notice` is never cleared, so the same text again is a new event; the 60 s tag limit handles bursts.
    model.$notice.sink { [weak self] text in self?.noticeChanged(text) }.store(in: &bag)
    // A thread session's lines are not in `notice` (the menu shows them apart from Main's): its banners come from the events.
    model.onThreadNeedsYou = { [weak self] in self?.notify(.needsYou) }
    model.onThreadFailed = { [weak self] thread, name, code in self?.threadFailed(thread: thread, name: name, code: code) }
    // The feed is not @Published (it would rebuild the menu bar scene on every frame): its change callback recomputes the pet's
    // inputs here, so a store change reaches him within the frame's own 250 ms coalescing.
    WebController.shared.onCompanionFeed = { [weak self] _ in self?.recompute() }
    WebController.shared.onModalKeepOut = { CompanionController.shared.setKeepOut($0, composer: $1, controls: $2) }  // a sheet or a control in the page: he steps off it
    WebController.shared.objectWillChange.sink { [weak self] _ in DispatchQueue.main.async { self?.recompute() } }.store(in: &bag)
    SuperviseAgentHost.shared.objectWillChange.sink { [weak self] _ in DispatchQueue.main.async { self?.recompute() } }.store(in: &bag)  // "stopping" shows at once
    model.$status.removeDuplicates().sink { [weak self] _ in onMainLoop { self?.recompute() } }.store(in: &bag)
    timers.append(Timer.paced(every: 2, idle: 10) { [weak self] in self?.recompute() })
    path.pathUpdateHandler = { [weak self] p in
      if p.status != .satisfied { Task { @MainActor in self?.clearOutage() } }
    }
    path.start(queue: .main)
    schedule(5) { $0.readBridge() }
    schedule(60) { $0.pollRelay() }
    readBridge()
    pollRelay()
    recompute()
  }

  private func schedule(_ every: TimeInterval, _ f: @escaping @MainActor (StatusCoordinator) -> Void) {
    timers.append(Timer.commonRepeating(every: every) { [weak self] _ in
      MainActor.assumeIsolated { if let self { f(self) } }
    })
  }

  /// A banner the page asked for. While the pet can show a reply himself (on, awake, mic off, fed, not busy with something that
  /// outranks it), his bubble replaces the page's reply banner (spec 4.3), and the thread on screen gets neither. Any other banner,
  /// and every other condition, is untouched.
  func webNotify(title: String, body: String, navigate: String, tag: String?, companion: CompanionController = .shared) {
    if companion.dropsReplyBanner(body: body, navigate: navigate) { return }
    if let n = NotificationPolicy.web(title: title, body: body, navigate: navigate, tag: tag, windowIsKey: false) {
      Notifier.shared.show(n)
    }
  }

  /// The fixed-phrase reply banner he posts himself when he took a reply and then could not show it.
  func postReplyBanner(thread id: String, name: String) {
    Notifier.shared.show(NotificationPolicy.replyBanner(agent: agentName, thread: name, id: id))
  }

  // MARK: inputs

  /// How long SDK Main has had no process, on the monotonic clock. The tick notes it too, so it counts with the menu shut.
  func sdkDownFor(running: Bool) -> Double { sdkDown.downFor(running: running, now: ProcessInfo.processInfo.systemUptime) }

  /// The same rule the worker manager's home is chosen by (`TalosHomeChange.home`), so the two halves of the app read one folder.
  private var appHome: String {
    TalosHomeChange.home(
      configEnv: model?.supervisor.currentConfig().env ?? [:], processEnv: ProcessInfo.processInfo.environment,
      userHome: NSHomeDirectory())
  }

  private func readBridge() {
    let home = appHome
    Task.detached {
      let data = FileManager.default.contents(atPath: home + "/status.json")
      let cfgData = FileManager.default.contents(atPath: home + "/config.json")
      let name = CrashPost.readAppConfig(cfgData).agentName
      let qw = QuietWindow.read(cfgData)
      let status = data.flatMap(BridgeStatus.decode)
      let h = status?.health(now: Date(), pidAlive: BridgeStatus.processAlive)
      let down = h == .relayDown ? status : nil
      let trouble = down?.relayTrouble
      let network = trouble?.networkAsk(host: nil) == nil
        ? nil : trouble?.networkAsk(host: JoinUndo.currentHost(bridgeEnv: try? String(contentsOfFile: home + "/bridge.env", encoding: .utf8)))
      let supStatus = FileManager.default.contents(atPath: home + "/" + SdkMainStop.statusFile)
      let stopped = SdkMainStop.helperStopped(supStatus)
      let stuck = SdkMainStop.helperStuck(supStatus)
      let workers = SdkWorkers.read(talosHome: home)
      let sdk = SdkMenu.snapshot(threads: SdkMenu.configThreads(cfgData), workers: workers, bridge: h)
      let threadBusy = if case .ok(let threads) = workers { threads.values.contains { $0.state == "busy" } } else { false }
      let backgroundStart: Date? = if case .ok(let threads) = workers { threads.values.compactMap(\.backgroundStartedAt).max() } else { nil }
      await MainActor.run {
        self.setIfChanged(\.sdk, to: sdk)
        // The agent just lost the Talos server: ask the server now, so the menu does not say "connected" for up to a minute (#1899).
        let justCut = h == .relayDown && self.bridge == .healthy
        self.bridge = h
        self.setIfChanged(\.connectedBridgeStart, to: h == .healthy ? status?.startedAt : nil)
        let recent = status?.unseenOldestAt.map { (0...900).contains(self.now().timeIntervalSince($0)) } == true
        self.bridgeWorking = !sdk.stale && (threadBusy || status?.workPending == true || recent)
        self.threadBackgroundStartedAt = sdk.stale ? nil : backgroundStart
        self.network = network
        // A working link, a blocked network or a refusal has its own explanation.
        switch down?.relayCause {
        case nil, "dns_failed", "refused", "timeout", "unexpected_response": self.bridgeAllowsOutage = h != .healthy
        default: self.bridgeAllowsOutage = false
        }
        if !self.bridgeAllowsOutage { self.clearOutage() }
        if justCut { self.pollRelay() }
        self.helperStopped = stopped
        self.helperStuck = stuck
        if let m = self.model, m.mainOnSdk { _ = self.sdkDownFor(running: m.sdkMainRunningNow) }
        if let name { self.setIfChanged(\.agentName, to: name) }
        self.quiet = qw
        self.bridgeRead = true
        self.recompute()
      }
    }
  }

  private func clearOutage() {
    outage = nil
    WebController.shared.setIfChanged(\.offersAnotherServer, to: false)
  }

  /// Only the existing health check counts. A missing chat or a sign-in page is not a missing server.
  private func noteOutage(_ relay: RelayOrigin, status: Int?, error: URLError.Code?) {
    let web = WebController.shared
    guard !web.onOwnServer, bridgeAllowsOutage, path.currentPath.status == .satisfied,
      status == 404 || (status ?? 0) >= 500 || error == .cannotFindHost || error == .cannotConnectToHost || error == .timedOut
    else { clearOutage(); return }
    let now = ProcessInfo.processInfo.systemUptime
    if outage?.origin != relay {
      clearOutage()
      outage = Outage(origin: relay, start: now)
    }
    guard var current = outage, !web.offersAnotherServer else { return }
    let missing = status == 404 || error == .cannotFindHost
    current.missingSince = missing ? (current.missingSince ?? now) : nil
    outage = current
    guard current.hintDue(at: now), !current.checkingInternet else { return }
    outage?.checkingInternet = true
    Task {
      let online = await Reachability.githubAnswers()
      guard outage?.start == current.start else { return }
      outage?.checkingInternet = false
      guard online, web.relay == relay, !web.onOwnServer else { clearOutage(); return }
      if outage?.hintDue(at: now) == true { web.offersAnotherServer = true }
    }
  }

  /// Also the menu's "Try again".
  func pollRelay() {
    guard let relay = WebController.shared.relay else { clearOutage(); relayOK = nil; relayChecks = .init(); return }
    let url = relay.url.appending(path: "healthz")
    var req = URLRequest(url: url)
    req.timeoutInterval = 8
    let session = URLSession(configuration: .default, delegate: OwnServerPin.Delegate(), delegateQueue: nil)
    defer { session.finishTasksAndInvalidate() }
    session.dataTask(with: req) { data, resp, error in
      let status = (resp as? HTTPURLResponse)?.statusCode
      let direct = resp?.url == url
      let ok = (resp as? HTTPURLResponse).map { RelayHealth.ok(status: $0.statusCode, body: data ?? Data()) } ?? false
      Task { @MainActor in
        guard relay == WebController.shared.relay else { return }
        self.noteOutage(relay, status: direct ? status : nil, error: (error as? URLError)?.code)
        self.relayOK = ok
        if let wait = self.relayChecks.answered(ok: ok) {
          Task { @MainActor in
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            self.relayChecks.retrying()
            self.pollRelay()
          }
        }
        self.recompute()
      }
    }.resume()
  }

  private func recompute() {
    guard let model else { return }
    let st = model.status
    let session: HealthModel.Session
    if !model.configured {
      session = .notConfigured
    } else if MovedAwayController.shared.moved != nil {
      session = .stopped(MovedAway.menuLine)
    } else {
      session = Self.session(phase: st.phase, onSdk: st.mainRuntime == .sdk, activity: st.agentActivity, helperStopped: helperStopped, quitStopping: SuperviseAgentHost.shared.quitStopping)
    }
    // A supervisor restart that came back without a dev-channel dialog never raises `autoConfirmed`: notice it here.
    if let prev = lastPhase, prev == .cleaningUp || prev == .waitingToRestart, st.phase == .starting || st.phase == .running,
      st.startKind == .supervisorRestart
    {
      notify(.restartedAfterCrash)
    }
    lastPhase = st.phase
    let next = HealthModel.summarize(
      .init(
        session: session, sessionNeedsYou: SdkMainStop.menuNeedsYou(own: st.needsYou != nil || st.agentUnreachable, onSdk: st.mainRuntime == .sdk, helperStuck: helperStuck), badge: WebController.shared.needsYou, bridge: bridge,
        relayReachable: relayOK, relayConfigured: WebController.shared.hasRelay, host: st.host == .tmux ? "tmux" : "owned pty"))
    setIfChanged(\.summary, to: next)  // @Published fires on every set: the menu bar scene rebuilds only on a real change
    companionInputs = Self.companionInputs(
      phase: st.phase, configured: model.configured, activity: st.agentActivity, sessionNeedsYou: SdkMainStop.menuNeedsYou(own: st.needsYou != nil, onSdk: st.mainRuntime == .sdk, helperStuck: helperStuck),
      badge: WebController.shared.needsYou, relayFailures: relayChecks.failures, relayConfigured: WebController.shared.hasRelay,
      agentName: agentName, quiet: quietNow, quietWindow: quiet, collected: collected,
      feed: WebController.shared.companionFeed, pageStatus: WebController.shared.companionPageStatus,
      threads: WebController.shared.threads.map { CompanionThreadRef(id: $0.id, name: $0.name) },
      windowIsKey: WebController.shared.windowIsKey, onSdk: st.mainRuntime == .sdk)
    let paneBusy = model.workers?.snapshot().threads.values.contains { $0.state == "busy" } == true
    let mainBusy = st.sdkMainBusy || st.agentActivity == "busy"
    let feed = companionInputs.feed
    // The page also shows a command moved to the background as busy. The host distinguishes it from a turn.
    let liveTurn = st.sdkBackgroundStartedAt == nil && feed?.link == .online && feed?.macOnline == true && feed?.busy == true
    let at = now()
    let background = [threadBackgroundStartedAt, st.sdkBackgroundStartedAt].contains { start in
      guard let start else { return false }
      return (0..<(12.0 * 3600)).contains(at.timeIntervalSince(start))
    }
    KeepAwake.shared.work(.sessions, running: bridgeWorking || mainBusy || paneBusy || liveTurn || background)
    onCompanionChange?()
  }

  /// The menu's session for the supervisor's phase. On the SDK the app's own phase stays idle (the helper runs Main), so idle reads as running
  /// unless the helper's published phase says stopped (#1432, #1419: after Quit and stop the menu said "running" with no Main process).
  /// While the owner's "Quit and stop" waits for the SDK host (`quitStopping`) it is one state, stopping, whatever the phase says (#1865).
  static func session(phase: Supervisor.Phase, onSdk: Bool, activity: String?, helperStopped: Bool, quitStopping: Bool = false) -> HealthModel.Session {
    if quitStopping { return .stopping }
    switch phase {
    case .idle: return onSdk && !helperStopped ? .running(activity: nil) : .notStarted
    case .blocked: return .blocked
    case .starting: return .starting
    case .running: return .running(activity: activity)
    case .cleaningUp, .waitingToRestart: return .restarting
    case .stopping: return .stopping
    case .stopped(let r): return .stopped(describe(r))
    }
  }

  /// The companion's picture of the session. The owner's own stop is a flag, never compared by text. A relay that failed twice
  /// running is Down; one failure is not.
  static func companionInputs(
    phase: Supervisor.Phase, configured: Bool, activity: String?, sessionNeedsYou: Bool, badge: Int, relayFailures: Int,
    relayConfigured: Bool, agentName: String, quiet: Bool?, quietWindow: QuietWindow?, collected: Int,
    feed: CompanionFeed? = nil, pageStatus: CompanionPageStatus = .down, threads: [CompanionThreadRef] = [],
    windowIsKey: Bool = false, onSdk: Bool = false
  ) -> CompanionInputs {
    var i = CompanionInputs()
    if !configured {
      i.session = .notConfigured
    } else {
      switch phase {
      case .idle: i.session = onSdk ? .running(busy: false) : .notStarted
      case .blocked: i.session = .blocked
      case .starting: i.session = .starting
      case .running: i.session = .running(busy: activity == "busy")
      case .cleaningUp, .waitingToRestart: i.session = .restarting
      case .stopping: i.session = .stopping
      case .stopped(let r):
        if case .user = r { i.session = .stopped(byOwner: true) } else { i.session = .stopped(byOwner: false) }
      }
    }
    i.sessionNeedsYou = sessionNeedsYou
    i.needs = badge
    i.relayDown = relayConfigured && relayFailures >= 2
    i.agentName = agentName
    i.quiet = quiet
    i.quietWindow = quietWindow
    i.collected = collected
    i.feed = feed
    i.pageStatus = pageStatus
    i.threads = threads
    i.windowIsKey = windowIsKey
    return i
  }

  // MARK: supervisor events -> notifications

  private func noticeChanged(_ text: String) {
    if let event = SupervisorNotice.event(for: text) { notify(event) }
  }

  /// Supervisor banners stay quiet inside the owner's quiet window (like the relay's Mac-side alarms); the menu still shows it.
  func notify(_ event: NotificationPolicy.Supervisor) {
    if quiet?.isQuiet(now()) == true {
      collected += 1  // collected for Morning, shown by the companion's still dot
      return
    }
    Notifier.shared.show(NotificationPolicy.notice(event, agent: agentName))
  }

  /// A thread session ended as failed. Quiet inside the owner's quiet window, like every supervisor banner; the menu line stays.
  func threadFailed(thread: String, name: String, code: String) {
    if quiet?.isQuiet(now()) == true {
      collected += 1
      return
    }
    Notifier.shared.show(ThreadNotices.failedBanner(agent: agentName, thread: thread, name: name, code: code))
  }

  static func describe(_ r: Supervisor.StopReason) -> String {
    switch r {
    case .user: return "stopped"
    case .crashLoop: return "stopped restarting after repeated crashes"
    case .resumeMissing: return "the conversation can't be resumed"
    case .noNotice: return "the restart wasn't confirmed"
    case .crashedNoAutoRestart: return "crashed (auto-restart is off)"
    case .cleanExitLoop: return "stopped restarting: it keeps exiting cleanly"
    case .startFailed: return "couldn't start"
    case .tmuxUnanswered, .tmuxResetFailed: return "couldn't reach its background window"
    }
  }
}
