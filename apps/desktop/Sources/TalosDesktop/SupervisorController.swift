import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Glue between the supervisor and the menu/windows. Thin on purpose (D2): the logic lives in TalosSupervisor.
/// The supervisor runs only when `desktop.json` exists; with no file nothing starts (the owner sets it up first, by
/// importing his command or with Adopt).
@MainActor
final class SupervisorController: ObservableObject {
  nonisolated static let supportDir = NSHomeDirectory() + "/Library/Application Support/Talos"
  static let configPath = supportDir + "/desktop.json"
  static let auditPath = NSHomeDirectory() + "/Library/Logs/Talos/supervisor.log"

  @Published var status: Supervisor.Status
  @Published var configured: Bool
  @Published var notice: String = ""
  /// The text the last supervisor `.needsYou` event put in `notice`. While `notice` still equals it, the menu follows `status.needsYou`.
  private(set) var needsYouEventNotice: String?
  /// What the menu says about thread sessions, apart from Main's `notice`: it is true or stale by what the worker manager says
  /// about the thread, never by Main's phase. Recomputed on a worker event and at the once-a-second refresh.
  @Published private(set) var threadNotice: String = ""
  private var threadNotices = ThreadNotices()
  private var threadNames: [String: String] = [:]
  /// What the worker manager says now: thread to prompt for the waiting ones, and the threads whose record says failed. Lock
  /// reads, never the workers' queue. Tests replace it.
  var threadFacts: @MainActor (SupervisorController) -> (waiting: [String: String], failed: Set<String>) = { m in
    guard let w = m.workers else { return ([:], []) }
    return (w.needsYou(), Set(w.snapshot().threads.filter { $0.value.state == "failed" }.keys))
  }
  /// Thread id to name, from the agent's config.json. Read when a worker event arrives. Tests replace it.
  var readThreadNames: @MainActor (SupervisorController) -> [String: String] = { m in
    SessionSwitcher.names(fromConfig: FileManager.default.contents(atPath: m.workersHome + "/config.json"))
  }
  /// A thread session failed: the banner (StatusCoordinator sets this; the menu line is `threadNotice`).
  var onThreadFailed: (@MainActor (_ thread: String, _ name: String, _ code: String) -> Void)?
  @Published var adopt: AdoptPlan?
  @Published var adoptNote: String = ""
  /// "Find a running session" is reading the other session (the login shell and `claude`, up to about 20 s), off the main thread.
  @Published private(set) var adoptLooking = false
  /// The three reads behind "Find a running session". They block, so they never run on the main thread. Tests replace them.
  var adoptLookup: @Sendable (Supervisor, SystemProbe, DesktopConfig) -> AdoptLookup = SupervisorController.lookForSession
  /// Bumps when Create, Adopt, Choose, Import or Adopt-a-session rewrites the config, so an open Settings window reloads its text boxes.
  @Published var configRevision = 0

  /// The running app's controller, for the main window's Terminal screen: it must not depend on the Terminals window having
  /// been opened (nothing attached the model to it on a normal launch, and the page showed no tabs).
  static weak var current: SupervisorController?

  let supervisor: Supervisor
  /// The tmux socket the agent's host runs on (nil without tmux): `talos` in the app. The one name the owner's reset looks at, signals and
  /// ends; a test that builds a controller names its own `talos-test-*` socket (`init(socket:)`), so it can never reach the owner's server.
  let tmuxSocket: String?
  /// Option C (docs/OPTION-C.md): thread sessions. Runs only with the tmux host; starts nothing until the owner
  /// switches a thread to "Own session" and main's bridge writes a wake file for it.
  /// Replaced only when the Talos home changes with no thread session running (`followTalosHome`).
  private(set) var workers: WorkerManager?
  /// The Talos home `workers` was built for.
  private(set) var workersHome: String
  private var movingHome = false
  /// The app's own environment as it was at launch: the home is judged against it, not against a later `setenv`.
  let launchEnv: [String: String]
  /// Whether a thread session may be running from the manager's home (a lock read). Tests replace it.
  var workersMayRun: @MainActor (WorkerManager) -> Bool = { $0.snapshot().anyMayBeRunning }
  let workerBox = WorkerBox()
  /// The app's own updater (AutoUpdateWiring.swift); nil until set up, and never for a desktop.json that cannot be read.
  var autoUpdater: AutoUpdater?
  /// The updater's timer and the Allow-updates question are started once, at launch or when setup finishes (AutoUpdateWiring.swift).
  var autoUpdaterStarted = false
  var clonePromptsWired = false
  /// The Talos home the updater was built for.
  var autoUpdaterHome: String?
  /// Settings edits handed to the supervisor that it has not applied yet, and the config with them laid on: what a reader on the
  /// main thread sees meanwhile (`configNow`), so no caller waits on the supervisor's queue to read its own change back.
  private var pendingEdits = 0
  private var pendingConfig: DesktopConfig?
  let probe = LiveSystem()
  let hostKind: HostKind
  let tmuxAttach: [String]?
  /// `tmux has-session` for the agent: a failed start leaves the session and its dead pane behind (audit D43).
  let tmuxHasSession: [String]?
  /// Bumped by Import with what it just did, so Mac settings can say so (U7). Empty when nothing is to be said.
  @Published var importNote: String = ""
  /// Whether any thread's own session may be running in tmux. Read off the main thread and published, so a view never waits on
  /// the worker manager's queue. Locks the host picker (see `HostChoice.canChange`).
  @Published var workersRunning = false
  /// Whether a usable tmux (3.2+) exists. Found once at launch: it runs a process, so no view asks for it.
  var tmuxUsable: Bool
  private var refresh: Timer?
  /// Ends a phone sign-in's login at quit (`wire`).
  private var quitObserver: NSObjectProtocol?
  /// The popup for a thread session's start-up questions (NeedsYouPopup.swift); it never takes the keyboard.
  private var needsYouPopups: NeedsYouPopupController?
  /// Settings changed before setup wait here (U8); see `PreSetup`.
  let store: SettingsStore

  /// The config the app starts with and whether `desktop.json` exists. Without the file, settings changed before setup come back.
  /// `unreadable`: the file is there and cannot be read. The defaults stand in only so the app can come up and say so; nothing is
  /// started from them and nothing is saved over the file (the supervisor refuses both).
  /// A file whose agent folder is gone is set aside as desktop-old-<date>.json first (`StaleConfig`), so it reads as no file.
  static func startupConfig(
    store: SettingsStore, path: String = configPath, home: String = NSHomeDirectory()
  ) -> (config: DesktopConfig, hasFile: Bool, unreadable: Bool) {
    StaleConfig.startup(path: path, home: home, store: store)
  }

  /// The app's version, for the `setup_by` stamp of the desktop.json its setup creates.
  static let appVersion: String = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "dev"

  /// The menu's "Set up Talos…": a desktop.json that went stale while the app ran (the agent folder deleted, say) is set aside now, as at
  /// launch, so the setup screens open instead of Advanced. True when it was.
  @discardableResult
  func setAsideIfStale() -> Bool {
    guard StaleConfig.setAside(configPath: Self.configPath, home: NSHomeDirectory()) != nil else { return false }
    configured = false
    newInstall = true  // the setup that follows has no valid file: it is a fresh one (`NewInstall`)
    configRevision += 1
    return true
  }

  /// This launch is a new install (`NewInstall.isNew`, decided in App.init before anything made desktop.json). The first setup that creates
  /// the file writes `sdk_default: true` with it; a relaunch before setup finishes still counts as new, since the file does not exist yet.
  private var newInstall: Bool

  init(store: SettingsStore = DefaultsStore(), socket: String = TmuxCommands.defaultSocket, newInstall: Bool = false) {
    self.store = store
    self.newInstall = newInstall
    let start = Self.startupConfig(store: store)
    let cfg = start.config
    configured = start.hasFile
    // A file that exists is the truth. Values held from before it was made are stale, and a later Import or Adopt must not lay
    // them over the live settings.
    // (Not for a file that cannot be read: nothing of the owner's is dropped while his setup is in doubt.)
    if start.hasFile, !start.unreadable { PreSetup.finish(store: store, fileExists: true) }
    let env = ProcessInfo.processInfo.environment
    launchEnv = env
    let host: PtyHost
    var attach: [String]?
    var has: [String]?
    let located = Self.locateTmux(env: env)
    var foundTmux = located.path
    // The probe did not answer in time (or the owner's tmux failed it some other way), and a server of ours is alive (a pane Main from before): this launch
    // attaches through tmux, as it always did, rather than leave that pane unwatched.
    if foundTmux == nil, let c = located.check, let t = located.tried,
      TmuxRescue.apply(c, tmux: t, bundledDir: BundledTools.dir, ownServerRuns: !c.works && TmuxServerCheck.runs(socket: socket), auditPath: Self.auditPath)
    { foundTmux = t }
    // The bundled tmux crashed on start (#1386): Main moves to the SDK by itself, and the owner gets one plain line (below, after the supervisor exists).
    var tmuxFallbackLine: String?
    if let c = located.check, !c.works, TmuxHealth.isBundled(located.tried ?? "", dir: BundledTools.dir) {
      tmuxFallbackLine = TmuxFallback.apply(
        c, configPath: Self.configPath, bridgeConfigPath: Self.talosHome(cfg: cfg, env: env) + "/config.json",
        ownServerRuns: c.timedOut && TmuxServerCheck.runs(socket: socket))
      TmuxFallback.audit(c, to: Self.auditPath)
    }
    let tmuxConf = Bundle.main.path(forResource: "tmux", ofType: "conf")
    tmuxUsable = foundTmux != nil && tmuxConf != nil  // what the host choice below can actually use
    if cfg.host != .direct, let tmux = foundTmux, let conf = tmuxConf {
      let cmds = TmuxCommands(tmux: tmux, socket: socket, configPath: conf)
      host = TmuxPtyHost(commands: cmds, launchDir: LaunchFile.dir(talosHome: Self.talosHome(cfg: cfg, env: env)), baseEnv: env)
      attach = cmds.attach()
      has = cmds.hasSession()
    } else {
      host = SwiftTermPtyHost()
    }
    hostKind = host.kind
    tmuxSocket = (host as? TmuxPtyHost)?.socketName
    tmuxAttach = attach
    tmuxHasSession = has
    let box = workerBox
    workersHome = Self.talosHome(cfg: cfg, env: env)
    var opts = Supervisor.Options(
      name: TmuxCommands.mainSession, configPath: Self.configPath, home: NSHomeDirectory(), auditLogPath: Self.auditPath)
    // our own worker panes never block main's takeover check (OPTION-C 4.4)
    opts.siblingGroups = { box.groups }
    opts.launchTrust = Self.launchTrust
    opts.addsChannelsFlag = true  // a saved or imported command without the channels flag still starts Main with it
    opts.managedDir = MainManagedSettings.systemDir
    opts.checksBridge = true  // Main's Talos bridge must show a live status after the warning is answered, or the owner is told
    opts.readsMainRuntime = true  // desktop.json's `main.runtime`: on the SDK there is no pane (MainRuntimeChoice)
    // The bridge's live file (`<talos home>/run/main-sdk-live`) says whether Main's SDK child still runs (MainSdkLive). The supervisor reads it from its own
    // talos home, the one the pane file and the hold use, so a home the config moves to is followed and the app's process env never decides.
    opts.readsSdkLive = true
    opts.configKnownUnreadable = start.unreadable
    opts.ownTmuxSocket = socket  // "is our tmux server alive?" is a ps look at this socket, whatever host the probe left us with
    opts.directTmuxPath = foundTmux ?? located.tried  // asked for our own pane even when its probe failed
    opts.tmuxPath = foundTmux  // the takeover check asks every tmux server of this user which panes run in the agent folder
    opts.resetHold = { [box] on in box.manager?.holdForReset(on) }  // the thread sessions' manager holds still while the server is reset
    let sup = Supervisor(options: opts, host: host, probe: probe)
    supervisor = sup
    workers = Self.makeWorkers(cfg: cfg, env: env, probe: probe, mainPid: { sup.status.childPid ?? 0 }, current: { sup.currentConfig() },
      mainNarrowed: { sup.status.mainNarrowed }, runningArgs: { sup.status.runningArgs }, savedIsConfirmed: { sup.savedLaunchIsConfirmed($0, claude: $1) })
    status = supervisor.status
    // Before setup the file doesn't exist and the supervisor would start from the defaults: hand it the held values.
    if !start.hasFile {
      sup.updateConfig(cfg)
      sup.drain()  // ticking has not started, so this is instant; `currentConfig()` below must see the held values
    }
    supervisor.onEvent = { [weak self] e in Task { @MainActor in self?.handle(e) } }
    wire(workers)
    // the Mac popup: the workers' dialogs, and Main's own development-channels warning (no bridge runs while Main waits on it).
    // The box, not the manager: the popup follows a manager that was replaced for a new Talos home.
    needsYouPopups = NeedsYouPopupController(
      source: MainAndWorkersPopupSource(workers: box, main: sup),
      quiet: { MainActor.assumeIsolated { NeedsYouPopupController.statusQuiet() } })
    refresh = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      Task { @MainActor in self?.refreshNow() }
    }
    // The updater exists from the first launch, with its timer off until Talos is set up: Check for Updates answers before sign-in.
    prepareAutoUpdater()
    if supervisor.status.configUnreadable {
      // Nothing starts: not Main, not a thread session (the workers were built from the defaults too). The menu says why.
      notice = SupervisorNotice.configUnreadable
    } else if configured {
      supervisor.startTicking()
      // A rescue relaunch (Quit & Reopen) joins a live session but never starts a new one by itself.
      supervisor.attachOrStart(allowColdStart: cfg.startSessionOnLaunch && !RelaunchWatchdog.isRelaunch(CommandLine.arguments))
      workers?.startTicking()
      startAutoUpdater()
      startSuperviseAgent()
      let relaunch = RelaunchWatchdog.isRelaunch(CommandLine.arguments)
      Task { @MainActor [weak self] in await self?.startSdkMainAfterQuitStop(relaunch: relaunch) }
    }
    if let line = tmuxFallbackLine, notice.isEmpty { notice = line }
    // A tap on a banner opens the pane before any menu button has attached a model to it.
    Self.current = self
    TerminalWindowController.shared.attach(model: self)
    applyDesktopHandoff()  // the bridge may have left a file while the app was quit
  }

  /// The once-a-second look: the supervisor's status, whether a thread session runs, the thread sessions' menu line, and whether
  /// desktop.json now names another Talos home. Lock reads only; nothing here waits on a queue.
  func refreshNow() {
    status = supervisor.status
    if let w = workers {
      WorkersRunningPoll.poll(w) { running in if self.workersRunning != running { self.workersRunning = running } }
    }
    refreshThreadNotice()
    followTalosHome()
    applyDesktopHandoff()
    let appHome = Self.talosHome(cfg: supervisor.currentConfig(), env: launchEnv)
    ScreenHelperHost.shared.follow(home: appHome)
    RemoteShellController.shared.follow(home: appHome)
  }

  /// Everything the controller hangs on a worker manager, for the one built at launch and for one built for a new Talos home.
  private func wire(_ m: WorkerManager?) {
    workerBox.manager = m
    guard let m else { return }
    let sup = supervisor
    // a signed-out thread session can be signed in from the phone (PhoneSignIn.swift); a login this app started ends with the app
    var signIn = m.phoneSignInDeps()
    signIn.ownerSigningIn = { ClaudeSignInCoordinator.shared.isRunning }
    signIn.watchMain(sup)
    m.attachPhoneSignIn(signIn)
    if quitObserver == nil {
      let box = workerBox
      quitObserver = PhoneSignInQuit.observe { box.manager?.phoneSignIn?.stopForQuit(within: 1) }
    }
    // Main's development-channels warning, when refused, goes to the owner as a card the bridge posts (SupervisorDevCard.swift)
    m.setMainDialog { [weak sup] in sup?.status.devDialog ?? sup?.status.paneDialog }
    // a worker stuck on a prompt gets one line in its own thread, through the same signed `talos-app post` main's notices use
    m.postNotice = { [weak sup] thread, text in sup?.postToThread(thread, text: text) ?? .failed }
    m.onEvent = { [weak self] e in Task { @MainActor in self?.handleWorker(e) } }
    // asked from the worker queue: nothing here waits for the main thread. False when there is no controller to ask.
    m.openTerminals = { [weak self] thread in
      guard self != nil else { return false }
      Task { @MainActor in self?.showThreadTerminal(thread) }
      return true
    }
    // a login card's button: the in-app sign-in, never a terminal
    m.openSignIn = { [weak self] _ in
      guard self != nil else { return false }
      Task { @MainActor in self?.showSignIn(startNow: true) }
      return true
    }
  }

  /// desktop.json can name another Talos home after the app opened (an imported `TALOS_APP_HOME=… claude …`). Main and its bridge
  /// use it from their next start; a worker manager still watching the old home would leave every own-session thread to Main
  /// with nothing said. With no thread session running the manager is rebuilt for the new home; with one running nothing moves
  /// (it would be orphaned) and the menu says a restart is needed.
  func followTalosHome() {
    rebuildUpdaterIfHomeMoved()  // the updater follows the home too (AutoUpdateWiring.swift)
    guard let old = workers, !movingHome, !supervisor.status.configUnreadable else { return }
    let cfg = supervisor.currentConfig()
    let env = launchEnv
    let wanted = Self.talosHome(cfg: cfg, env: env)
    switch TalosHomeChange.plan(built: workersHome, wanted: wanted, workersMayRun: workersMayRun(old)) {
    case .same:
      if notice.hasPrefix(TalosHomeChange.restartPrefix) { notice = "" }
    case .restartNeeded:
      // never over another line (Main's own "needs you" must not be replaced once a second): it waits for the menu to be free
      let text = TalosHomeChange.restartNotice(to: wanted)
      if notice.isEmpty || (notice.hasPrefix(TalosHomeChange.restartPrefix) && notice != text) { notice = text }
    case .move:
      movingHome = true
      let sup = supervisor
      let o = old.options
      // `detach` waits for the tick in flight (its tmux calls), so it runs off the main thread
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        old.detach()
        // that last tick may have started a session after the look above: then nothing moves
        let started = old.snapshot().anyMayBeRunning
        Task { @MainActor in
          guard let self else { return }
          self.movingHome = false
          guard !started else {
            if self.configured { old.startTicking() }  // it keeps its sessions; the next look says a restart is needed
            return
          }
          let made = Self.makeWorkers(
            cfg: cfg, env: env, probe: self.probe, mainPid: { sup.status.childPid ?? 0 }, current: { sup.currentConfig() },
            tmux: o.tmux, conf: o.tmuxConf, mainNarrowed: { sup.status.mainNarrowed },
            runningArgs: { sup.status.runningArgs }, savedIsConfirmed: { sup.savedLaunchIsConfirmed($0, claude: $1) })
          self.wire(made)
          self.workers = made
          self.workersHome = wanted
          if self.notice.hasPrefix(TalosHomeChange.restartPrefix) { self.notice = "" }
          if self.configured { made?.startTicking() }
        }
      }
    }
  }

  /// The key store that seals `confirmed_launch`: in memory until the app's own start swaps in the Keychain one (`TalosApp.init`), so a test that
  /// makes a controller never reads or writes the owner's Keychain.
  nonisolated(unsafe) static var launchTrust: LaunchTrust = MemoryLaunchTrust()

  nonisolated static func talosHome(cfg: DesktopConfig, env: [String: String]) -> String {
    TalosHomeChange.home(configEnv: cfg.env, processEnv: env, userHome: NSHomeDirectory())
  }

  /// The worker manager for Option C, or nil without tmux (workers live only in `tmux -L talos`, OPTION-C decision 1).
  /// Nothing here reads the login shell: this runs in `init`, on the main thread. A thread session's environment is built at each
  /// start by `WorkerLaunchEnv` (the login shell read in the background, `desktop.json` `env` as it is now on top), as Main's is.
  /// `tmux` and `conf` are for tests; the app finds its own.
  static func makeWorkers(
    cfg: DesktopConfig, env: [String: String], probe: SystemProbe, mainPid: @escaping @Sendable () -> Int32,
    current: (@Sendable () -> DesktopConfig)? = nil, tmux: String? = nil, conf: String? = nil, auditPath: String? = nil,
    mainNarrowed: (@Sendable () -> String?)? = nil, runningArgs: (@Sendable () -> [String]?)? = nil, savedIsConfirmed: (@Sendable (DesktopConfig, String) -> Bool)? = nil
  ) -> WorkerManager? {
    guard cfg.host != .direct, let tmux = tmux ?? findTmux(env: env),
      let conf = conf ?? Bundle.main.path(forResource: "tmux", ofType: "conf")
    else { return nil }
    let talosHome = Self.talosHome(cfg: cfg, env: env)
    let now = current ?? { cfg }
    let auditPath = auditPath ?? Self.auditPath
    let launchEnv = WorkerLaunchEnv(probe: probe, appEnv: env, overrides: { now().env }, auditLogPath: auditPath)
    launchEnv.refresh()  // in the background, so the first start usually finds it done
    let o = workerOptions(cfg: cfg, talosHome: talosHome, tmux: tmux, conf: conf, auditPath: auditPath)
    let m = WorkerManager(options: o, probe: probe, baseEnv: { launchEnv.env() }, mainPanePid: mainPid)
    m.launchSource = {
      var cfg = now()
      var src = Self.launchSource(cfg, loginEnv: launchEnv.env())
      if let r = runningArgs {
        let running = r()
        // the seal is read only when the saved launch is not the one Main runs (a Keychain read per tick is not worth it otherwise)
        let differs = LaunchPending.holdsThreads(saved: cfg.args, running: running, confirmedSaved: false)
        let held = differs && !(savedIsConfirmed?(cfg, src.claudePath) ?? false)
        if held {
          cfg.args = LaunchPending.argsForThreads(saved: cfg.args, running: running, pending: true)
          src = Self.launchSource(cfg, loginEnv: launchEnv.env())
          src.held = true
        }
      }
      return src
    }
    m.hasLoginEnv = { launchEnv.hasLoginEnv }
    // restart on update: desktop.json `env` as it is now is part of a thread session's launch spec (`launch-env`)
    m.updateRestart.launchEnv = { now().env }
    m.mainRunsNarrowed = mainNarrowed
    return m
  }

  /// The worker manager's options from desktop.json: the app's, and the read-only update report's (`UpdateCheckCLI`), so both work
  /// out a session's launch the same way.
  nonisolated static func workerOptions(cfg: DesktopConfig, talosHome: String, tmux: String, conf: String, auditPath: String?)
    -> WorkerManager.Options
  {
    // "auto" is looked up again at every tick (`launchSource`), once the login shell's PATH is known; a bare name runs off PATH
    var o = WorkerManager.Options(
      talosHome: talosHome, agentDir: cfg.agentDir, claudePath: cfg.claudePath == "auto" ? "claude" : cfg.claudePath,
      permissionFlag: MainArgs.bypassFlag(cfg.args),
      tmux: tmux, tmuxConf: conf)
    o.mainArgs = cfg.args
    o.managedDir = MainManagedSettings.systemDir
    o.auditLogPath = auditPath
    o.desktopJson = supportDir + "/desktop.json"
    // the app bundle's own sealed copy: never the checkout (a thread working there could edit the script that answers its own
    // prompts), and never a path guessed inside the agent folder (an older one keeps its hooks elsewhere)
    o.permissionHook = WorkerHook.appSource
    return o
  }

  /// The folder, claude path and permission flag as desktop.json says now (D10). The claude lookup is `MainClaude`'s, the one Main and
  /// setup use, run per call on the env already built (a few stat calls).
  nonisolated static func launchSource(_ cfg: DesktopConfig, loginEnv: [String: String]) -> WorkerManager.LaunchSource {
    WorkerManager.makeLaunchSource(cfg, loginEnv: loginEnv, home: NSHomeDirectory())
  }

  /// How many times tmux was looked for (it runs `tmux -V`). A test asserts a window being open adds none.
  nonisolated(unsafe) static var findTmuxCalls = 0
  private static let findTmuxLock = NSLock()
  /// What the probe said about each tmux path in this launch (guarded by `findTmuxLock`).
  nonisolated(unsafe) private static var probed: [String: TmuxHealth.Check] = [:]

  static func findTmux(env: [String: String]) -> String? { locateTmux(env: env).path }

  /// The tmux the app uses, and how it was judged. `tried` is the one that was found and asked, `path` is it when it answered. The copy
  /// inside the app is asked once per app version (`TmuxHealth`); one the owner installed is asked every time.
  static func locateTmux(env: [String: String]) -> (path: String?, tried: String?, check: TmuxHealth.Check?) {
    findTmuxLock.withLock { findTmuxCalls += 1 }
    // the process PATH, then Homebrew and ~/.local (a Finder or login-item launch has none of them on its PATH)
    guard
      let t = TalosAppLocator.findTmux(
        envPath: env["PATH"], home: NSHomeDirectory(), isExecutable: FileManager.default.isExecutableFile)
    else {
      return (nil, nil, nil)
    }
    // once per launch per tmux: makeWorkers asks again, and a probe is a process start (or two)
    if let known = findTmuxLock.withLock({ probed[t] }) { return (known.works ? t : nil, t, known) }
    let c = TmuxHealth.check(
      t, bundledDir: BundledTools.dir, appVersion: appVersion, cachePath: AutoSetup.appFolder(home: NSHomeDirectory()) + "/tmux-probe.json")
    if !c.timedOut { findTmuxLock.withLock { probed[t] = c } }  // like the cache on disk: a time-out is asked again
    return (c.works ? t : nil, t, c)
  }

  /// What "open the terminal when the agent needs you" does. Tests replace it with a spy.
  /// It orders the pane to the front but does not take the keyboard (a stray Return into a trust dialog would answer it for
  /// the owner) and stays away inside the owner's quiet window; the notice still shows in the menu.
  var openTerminalPane: @MainActor () -> Void = {
    if StatusCoordinator.shared.quietNow == true { return }
    TerminalWindowController.shared.show(takeFocus: false)
  }

  func handle(_ e: Supervisor.Event) {
    status = supervisor.status
    switch e {
    case .needsYou(let n):
      notice = "\(SupervisorNotice.needsYou): \(Self.describe(n, popup: status.safetyDialog != nil))"
      needsYouEventNotice = notice
    case .openSignIn:
      // shown, never forced on the owner: no activation, no key, and no login is started until he clicks (`showSignIn(startNow: false)`)
      if StatusCoordinator.shared.quietNow != true { showSignIn(startNow: false) }
    case .openTerminal:
      // Emitted when `open_terminal_on_dialog` is on. Nothing handled it, so the setting did nothing (audit D8).
      TerminalWindowController.shared.attach(model: self)
      openTerminalPane()
    case .autoConfirmed: notice = SupervisorNotice.restarted
    case .stoppedRestarting: notice = SupervisorNotice.stoppedRestarting
    case .resumeFailed: notice = SupervisorNotice.resumeFailed
    case .blocked(let b): notice = "\(SupervisorNotice.blocked)\(b.first.map { ": " + $0.message } ?? "")"
    case .confirmFailed: notice = SupervisorNotice.confirmFailed
    case .configUnreadable: notice = SupervisorNotice.configUnreadable
    case .recovered(let o): notice = SupervisorNotice.recovery(o)
    case .stopped(let r):
      switch r {
      case .user: notice = ""
      case .startFailed:
        let d = r.startDetail
        notice = d.isEmpty ? SupervisorNotice.couldNotStart : "\(SupervisorNotice.couldNotStart): \(d)"
      case .crashedNoAutoRestart: notice = SupervisorNotice.crashedNoRestart
      case .cleanExitLoop: notice = SupervisorNotice.cleanExitLoop
      default: break
      }
    default: break
    }
  }

  /// What the menu says about a thread session. The thread's own line goes out through `postNotice`; this is the Mac's side.
  /// A thread session's own lines go to `threadNotice`, never to `notice`: Main's staleness rules would hide a waiting line while
  /// Main is fine and keep it after the prompt was answered.
  func handleWorker(_ e: WorkerManager.Event) {
    switch e {
    case .needsYou(let thread, _):
      threadNotices.set(.waiting, thread: thread)
      threadNames = readThreadNames(self)
      refreshThreadNotice()
      onThreadNeedsYou?()
    case .noticeFailed(let thread):
      threadNotices.set(.untold, thread: thread)
      threadNames = readThreadNames(self)
      refreshThreadNotice()
    case .failed(let thread, let code):
      threadNotices.set(.failed(code: code), thread: thread)
      threadNames = readThreadNames(self)
      refreshThreadNotice()
      onThreadFailed?(thread, ThreadNotices.name(thread, names: threadNames), code)
    case .started(let thread, _):
      threadNotices.clear(thread: thread)
      refreshThreadNotice()
    case .recordsUnreadable(let threads, let others): notice = WorkersFileRead.entriesNotice(threads: threads, others: others)
    case .fileUnreadable: notice = WorkersFileRead.fileNoticeText
    default: break
    }
  }

  /// A thread session waits on a prompt: the "needs you" banner (StatusCoordinator sets this).
  var onThreadNeedsYou: (@MainActor () -> Void)?

  private func refreshThreadNotice() {
    let facts = threadFacts(self)
    setIfChanged(\.threadNotice, to: threadNotices.line(waiting: facts.waiting, failed: facts.failed, names: threadNames))
  }

  /// What the menu says for `notice`. The supervisor's own needs-you line describes `status.needsYou` as it is now: it puts the
  /// question back quietly (no event) after a blank screen or when another dialog's warning ends, so the text of the last event
  /// can be about a dialog that is gone. Every other notice, and a thread session's needs-you line, is shown as it was set.
  static func following(_ notice: String, eventNotice: String?, current: Supervisor.NeedsYou?, popup: Bool = false) -> String {
    guard let current, notice == eventNotice else { return notice }
    return "\(SupervisorNotice.needsYou): \(describe(current, popup: popup))"
  }

  static func describe(_ n: Supervisor.NeedsYou, popup: Bool = false) -> String {
    switch n {
    case .dialog(let what): return SupervisorNotice.mainDialog(what, popup: popup)
    case .confirmColdStart: return "accept the dev-channel warning in the Talos popup"
    case .restartNotConfirmed(let why): return "the restart's dialog wasn't confirmed (\(why.rawValue))"
    case .stuck: return "the session looks stuck"
    case .startStalled: return "Claude has not finished starting; choose Restart your agent to try again"
    case .bridgeNotLive(let why): return SupervisorNotice.bridgeNotLive(why)
    case .relayUnreachable(let code): return SupervisorNotice.relayUnreachable(closeCode: code)
    case .notReading: return SupervisorNotice.mainNotReading
    case .stalled(let at, let did): return SupervisorNotice.mainStalled(since: at, did: did)
    }
  }

  var statusLine: String {
    guard configured else { return SupervisorNotice.notSetUp }
    let s = status
    if s.configUnreadable { return SupervisorNotice.configUnreadableStatus }
    let host = s.host == .tmux ? "tmux" : "owned pty"
    switch s.phase {
    case .idle:
      if s.mainRuntime == .sdk { return MacWords.agentLine(MainRuntimeChoice.agentLineOnSdk) }
      if case .starting = s.tmuxWait { return "Agent: waiting. \(TmuxUnansweredText.waitingToStart)" }
      if s.tmuxWait == .checking { return "Agent: checking. \(TmuxUnansweredText.checking)" }
      return "Agent: not started · \(host)"
    case .blocked: return "Blocked: another agent is already using this account"
    case .starting: if case .starting = s.tmuxWait { return "Agent: waiting. \(TmuxUnansweredText.waitingToStart)" }
      return "Agent: starting · \(host)"
    case .running: return "Agent: running · \(host)\(s.childPid.map { " · pid \($0)" } ?? "")"
    case .cleaningUp, .waitingToRestart: return "Agent: restarting · \(host)"
    case .stopping: return s.tmuxWait == .stopping ? "Agent: stopping. \(TmuxUnansweredText.waitingToStop)" : "Agent: stopping"
    case .stopped(let r): return r.isFailure ? "Agent stopped. \(r.plainSentence)" : "Agent: stopped"
    }
  }

  // MARK: actions

  /// Whether Main runs on the SDK by what desktop.json (and the bridge's config) say now: read at each call, never held from launch.
  var mainOnSdkNow: Bool {
    OnboardingLive.isSdkRuntime(
      desktop: FileManager.default.contents(atPath: Self.configPath), bridgeConfig: FileManager.default.contents(atPath: workersHome + "/config.json"))
  }

  /// Every start (Start, Restart, a new conversation) asks this first. The saved terminal host applies at the next launch; until
  /// then a start would run the agent in the old host and leave it alive under the new one, so it is refused with the reason
  /// (`HostChoice.startBlock`). When it goes ahead, the Import note ("Nothing has started") is no longer true and goes.
  /// On the SDK nothing runs in a host, so a changed tmux never refuses the start.
  func prepareToStart() -> Bool {
    if let why = HostChoice.startBlock(
      saved: configNow.host, runningTmux: hostKind == .tmux, tmuxUsable: tmuxUsable, onSdk: mainOnSdkNow)
    {
      notice = why
      return false
    }
    importNote = ""
    return true
  }

  @discardableResult func start() -> Bool {
    guard prepareToStart() else { return false }
    supervisor.startTicking(); supervisor.start()
    return true
  }
  /// What finishing the setup does to start the session. False = it did not start (the reason is in `notice`). Tests replace it
  /// with a spy, so no test ever starts a real claude.
  /// The sentence of the last start the background helper did not take (#1432), nil while none failed: the setup's wait reads it so a
  /// refused start ends the wait at once, in the same words as `notice`. Cleared at every press that asks again.
  var sdkStartRefusal: String?
  var beginSession: @MainActor (SupervisorController) -> Bool = { $0.startFromPress() }
  /// The Blocked screen's one-shot answer (BlockedText.startAnywayButton). The supervisor refuses it unless it is blocked now
  /// and no holder is Telegram, so a stale click does nothing.
  /// The Blocked card's "Stop it and continue" and "Cancel" (BlockedText): the supervisor ends what the card named and goes on, or gives up.
  func stopOthersAndContinue() {
    supervisor.startTicking(); supervisor.stopOthersAndContinue()
  }

  func cancelBlocked() { supervisor.cancelBlocked() }

  func startAnyway() {
    guard prepareToStart() else { return }
    supervisor.startTicking(); supervisor.startAnyway()
  }
  func stop() { supervisor.startTicking(); supervisor.stop() }  // a stop is driven by the tick (its grace, its deadline): it starts the timer like every other action

  /// "Quit and stop the agent": the same quit as every other, with the stop forced. The quit is held until the stop has finished
  /// (SIGTERM, SIGKILL after the grace, kill-session) or 15 seconds have passed, so the menu never claims a stop that hasn't
  /// happened (D1-REVIEW finding 6). It goes through `QuitCoordinator`, which replies to AppKit when done, so `terminate` is
  /// called once and never re-enters.
  func stopThenQuit() {
    RelaunchGuard.shared.deliberateQuit()  // the owner asked: no rescue relaunch
    QuitCoordinator.shared.quitAndStop()
  }

  /// What the quit coordinator needs from the app. Called once the app is up.
  func installQuitHooks() {
    AppQuitMarker.clear(talosHome: workersHome)  // this start is not a quit: the helper may say its line again
    QuitCoordinator.shared.observePowerOff()
    QuitCoordinator.shared.hooks = QuitCoordinator.Hooks(
      inputs: { [weak self] in
        QuitPlan.Inputs(hostKeepsAgent: self?.hostKind == .tmux, sessionActive: self?.sessionIsUp ?? false)
      },
      stop: { [weak self] in
        guard let self else { return }
        self.supervisor.startTicking()  // the stop's grace and SIGKILL are driven by the tick
        self.supervisor.stop()
        self.stopSdkMainThroughHelper()  // #1467: on the SDK the supervisor above has no pane to stop; the helper runs Main
        // "stop the agent" means every session: nothing runs on with no supervisor. Asked, not waited for: the stop runs on
        // the workers' queue behind a tick that can take many seconds, and the quit's time limit is a timer on this thread.
        self.workers?.beginStopAll()
      },
      isStopped: { [weak self] in
        guard let self else { return true }
        guard self.workers?.isAllStopped ?? true else { return false }  // the thread sessions are still being stopped
        guard !self.sdkStopStillHolds else { return false }  // SDK Main is still up: the helper has not finished its stop
        let phase = self.supervisor.status.phase
        if case .stopped = phase { return true }
        return phase == .idle
      },
      reply: { NSApp.reply(toApplicationShouldTerminate: $0) },
      withdraw: { [weak self] in self?.supervisor.withdrawSdkHostFacts() },
      markQuit: { [weak self] in if let h = self?.workersHome { AppQuitMarker.write(talosHome: h, atMs: Date().timeIntervalSince1970 * 1000) } })
  }

  /// Asked before an SDK restart cuts a turn in progress; a test replaces it (the real one is a modal alert).
  var confirmSdkRestart: (String, String) -> Bool = { title, message in
    NSApplication.shared.activate(ignoringOtherApps: true)
    let a = NSAlert()
    a.messageText = title
    a.informativeText = message
    a.addButton(withTitle: MacWords.restartAgent)
    a.addButton(withTitle: "Cancel")
    return a.runModal() == .alertFirstButtonReturn
  }
  /// How long a restart waits for SDK Main to be up again before it says so.
  var sdkBackWait: Double = 90

  private var sdkLiveData: Data? { FileManager.default.contents(atPath: workersHome + "/" + MainSdkLive.file) }

  /// SDK Main runs or is stalled: its host's file names a live process (or the supervisor already says it is up).
  var sdkMainRunningNow: Bool {
    status.sdkMainUp || MainSdkLive.running(sdkLiveData, nowMs: Date().timeIntervalSince1970 * 1000)
  }

  func restart() {
    guard prepareToStart() else { return }
    // On the SDK no pane runs: the background helper is kickstarted, which starts SDK Main again from the code on disk (#1419)
    if mainOnSdkNow {
      // Main is stopped (the owner's Stop, a failed start): a kickstart would leave it stopped, so Restart sends the helper its start (#1432)
      if sdkHelperStoppedNow, !sdkMainRunningNow { return startSdkMainThroughHelper() }
      return restartSdk()
    }
    supervisor.startTicking(); supervisor.restartCold()
  }

  /// The helper's `launchctl` goes through the helper host's `run`, which a test replaces (never the real launchctl from a test).
  private func restartSdk() {
    guard sdkMainRunningNow else { return notice = SupervisorNotice.sdkRestartNothing }
    if MainSdkLive.busy(sdkLiveData), !confirmSdkRestart(RestartAgentMenu.busyTitle, RestartAgentMenu.busyWarning) { return }
    let run = SuperviseAgentHost.shared.run
    let live = workersHome + "/" + MainSdkLive.file
    let before = MainSdkLive.pid(sdkLiveData)
    let wait = sdkBackWait
    Task.detached { [weak self] in
      let out = SuperviseAgentRunner.kickstart(via: run)
      if !out.ok, !out.timedOut {
        await MainActor.run { self?.notice = SupervisorNotice.sdkRestartFailed }
        return
      }
      // Main is back when the host names a new process that has passed its start-up questions
      let until = Date().addingTimeInterval(wait)
      var back = false
      while Date() < until {
        let d = FileManager.default.contents(atPath: live)
        let look = MainSdkLive.look(d, nowMs: Date().timeIntervalSince1970 * 1000, staleSince: nil, monoNow: 0)
        if look.up, MainSdkLive.pid(d) != before { back = true; break }
        try? await Task.sleep(nanoseconds: 2_000_000_000)
      }
      if !back { await MainActor.run { self?.notice = SupervisorNotice.sdkRestartNotBack } }
    }
  }
  func startNewConversation() {
    guard prepareToStart() else { return }
    supervisor.startTicking(); supervisor.startNewConversation()
  }

  /// The rollback command (4.7), from the config as it is now. Built here from a lock read: `Supervisor.terminalCommand()` waits on
  /// the supervisor's queue, which a tick can hold for seconds.
  var terminalCommand: String {
    LaunchSpec.rollback(configNow, home: NSHomeDirectory()).render()
  }

  /// A saved id that is not a session id would be left out of the command, which would start a fresh conversation: refused instead,
  /// with the same reason the app's own start gives.
  func copyTerminalCommand() {
    if let id = configNow.session.id, !ResumeRewrite.isUUID(id) { return notice = SupervisorNotice.sessionIdInvalid }
    copy(terminalCommand)
  }

  func copyAttachCommand() {
    guard let a = tmuxAttach else { return }
    copy(a.map(LaunchSpec.shellQuote).joined(separator: " "))
  }

  private func copy(_ s: String) {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(s, forType: .string)
  }

  /// "Import a pasted command" (4.1). nil = saved (and `importNote` says so); a string is the reason it was not. `thenStart`:
  /// the setup is made, so start the session too, unless one is already running (it keeps the command it started with).
  func importCommand(_ text: String, thenStart: Bool = false) -> String? {
    importNote = ""
    do {
      let spec = try LaunchSpec.parse(text, home: NSHomeDirectory())
      // Settings changed before setup join the file now; the pasted line's own folder still wins over a held one.
      var c = PreSetup.base(for: settledConfig(), configured: configured, store: store)
      if let d = spec.agentDir { c.agentDir = d }
      c.claudePath = spec.program == "claude" ? "auto" : spec.program
      c.args = MainChannelFlag.ensured(spec.args)
      c.env = BridgeEnv.merged(spec.env)  // the bridge variables stay even when the pasted line has none (audit D45)
      if let id = spec.resumeId, id != c.session.id { c.session = DesktopConfig.Session(id: id, previousIds: c.session.previousIds) }
      guard commitSetup(c) else { return SetupText.importNotSaved(path: Self.configPath) }
      if sessionIsUp {
        importNote = SetupText.importSavedRunning
      } else {
        importNote = thenStart && beginSession(self) ? SetupText.importSaved : SetupText.importSavedNotStarted
      }
      return nil
    } catch let e as LaunchSpec.ParseError {
      return e.description
    } catch {
      return "\(error)"
    }
  }

  /// The setup is made: `desktop.json` is written (importing a command, Adopt and Create are the setup, so they may create it),
  /// the held pre-setup values are dropped and the supervisor and the workers go on. False when the file did not appear.
  /// This is the one place the main thread still waits for the supervisor's queue: its callers answer "was the file written" at
  /// once (Import, Adopt, Create), and they are the setup, not a settings change.
  /// What the setup builds on: the supervisor's config once its queue has run. The setup replaces the whole config, so it must
  /// start from what a tick in flight has just published (a new conversation id), not from a copy read before that tick ended.
  /// It waits, as `commitSetup` does right after.
  private func settledConfig() -> DesktopConfig {
    supervisor.drain()
    pendingConfig = nil  // every edit sent so far has been applied
    return supervisor.currentConfig()
  }

  /// `newInstall: false` for Adopt: that owner already runs Main in a terminal, so setup never gives it the SDK switch.
  private func commitSetup(_ c: DesktopConfig, newInstall allowed: Bool = true) -> Bool {
    // The file is there (so the check below would pass) but nothing was written: the supervisor refuses while it cannot be read.
    guard !refusedForUnreadableConfig() else { return false }
    // "New" has to hold for the home this setup chose (an Import may set TALOS_APP_HOME): a supervisor.json there is an upgrade.
    let home = Self.talosHome(cfg: c, env: launchEnv)
    // A supervisor.json counts only when this app stamped it (#1362): an old install's leftover must not keep a fresh setup off the SDK.
    let isNew = allowed && newInstall && !NewInstall.supervisorIsOurs(atPath: home + "/supervisor.json")
    supervisor.createConfig(c, newInstall: isNew, appVersion: Self.appVersion)  // a new install's file starts with sdk_default: true, before any start below
    supervisor.drain()
    pendingConfig = nil  // every edit queued before this has been applied, and `c` replaced the config
    guard FileManager.default.fileExists(atPath: Self.configPath) else { return false }
    newInstall = false  // only now: a first create that failed keeps it for the retry
    PreSetup.finish(store: store, fileExists: true)
    configured = true
    configRevision += 1
    startAutoUpdater()  // setup finished in this session: the updater's timer must not wait for a relaunch
    startSuperviseAgent()
    // setup finished: own-session threads must not wait for a relaunch (D10). Not while the manager is being replaced for a new
    // Talos home: this one is being let go, and the one that replaces it is started when the move ends.
    if !movingHome { workers?.startTicking() }
    return true
  }

  /// Create, Adopt and Choose end here: name the folder. Before setup this makes `desktop.json` with the Talos launch flags; after
  /// it only the folder changes (the launch command is the owner's, and a running session keeps its folder until it restarts).
  /// nil = saved; a string is the reason it was not.
  func useAgentFolder(_ dir: String, launchArgs: [String]) -> String? {
    let home = NSHomeDirectory()
    let shown = dir.hasPrefix(home + "/") ? "~" + dir.dropFirst(home.count) : dir
    guard configured else {
      var c = PreSetup.base(for: settledConfig(), configured: false, store: store)
      c.agentDir = shown
      c.args = launchArgs
      c.env = BridgeEnv.merged(c.env)
      return commitSetup(c) ? nil : SetupText.importNotSaved(path: Self.configPath)
    }
    guard !refusedForUnreadableConfig() else { return SupervisorNotice.configUnreadable }
    edit({ $0.agentDir = shown }, bumpRevision: true)
    return nil
  }

  /// The config as the main thread should read it: `currentConfig()` with the edits this controller has sent and the supervisor
  /// has not applied yet. Once they are all applied it is `currentConfig()` again.
  var configNow: DesktopConfig { pendingConfig ?? supervisor.currentConfig() }

  /// One settings edit, without waiting on the supervisor's queue (a tick holds it through its tmux calls and the login-shell
  /// read). The edit still runs there, on the config as it is at that moment; `configNow` shows it at once. `bumpRevision`: tell
  /// the open windows to reload, once `currentConfig()` has it.
  private func edit(
    _ change: @escaping @Sendable (inout DesktopConfig) -> Void, bumpRevision: Bool = false,
    through: ((@escaping @Sendable (inout DesktopConfig) -> Void, @escaping @Sendable () -> Void) -> Void)? = nil
  ) {
    var c = configNow
    change(&c)
    pendingConfig = c
    pendingEdits += 1
    let done: @Sendable () -> Void = { [weak self] in
      Task { @MainActor in
        guard let self else { return }
        self.pendingEdits -= 1
        if self.pendingEdits == 0 { self.pendingConfig = nil }
        // a refused edit (the settings file cannot be read) is not in the config: the windows reload and show what is
        if bumpRevision || self.supervisor.status.configUnreadable { self.configRevision += 1 }
      }
    }
    if let through { through(change, done) } else { supervisor.mutateConfig(change, then: done) }
  }

  /// With `desktop.json` unreadable no setting is saved (the supervisor refuses, whoever asks); this puts the reason in the menu at
  /// once, for the callers that report their own result. True when that is the case.
  private func refusedForUnreadableConfig() -> Bool {
    guard supervisor.status.configUnreadable else { return false }
    notice = SupervisorNotice.configUnreadable
    return true
  }

  /// Saves one Mac setting. The edit runs on the supervisor's own queue, so a change the supervisor made meanwhile (the
  /// conversation id) is kept. Before setup the file must not appear, so the values are held for Import or Adopt instead.
  /// It does not wait for the supervisor: read the result with `configNow`, not `supervisor.currentConfig()`.
  func saveSetting(_ edit: @escaping @Sendable (inout DesktopConfig) -> Void) {
    guard !refusedForUnreadableConfig() else { return }
    self.edit(edit)
    if !configured { PreSetup.record(configNow, in: store) }
  }

  /// The four switches the phone and the agent may hand over (`DesktopHandoff`), set by the one code the toggles run: the Advanced and General
  /// toggles call this, and so does the applier below, so a hand-off changes the toggles and everything that follows them as a tap would.
  /// `sdk_default` is written to desktop.json as that one key (`Supervisor.setSdkDefault`), never through the config's own save, so no stale copy
  /// of it can be written back; the other three are config fields saved like any setting. Keep-awake also tells the power assertion.
  func setSwitch(_ key: DesktopHandoff.Key, _ on: Bool) {
    switch key {
    case .sdkDefault:
      // before setup there is no file and a toggle must not make it (nothing runs to be moved yet); an unreadable file is the supervisor's refusal
      guard configured, !refusedForUnreadableConfig() else { return }
      supervisor.setSdkDefault(on) { [weak self] _ in Task { @MainActor in self?.configRevision += 1 } }  // the windows read the file again
    case .autoUpdate, .unstickMain, .keepAwakeOnAC:
      saveSetting { key.apply(on, to: &$0) }
      if key == .keepAwakeOnAC { KeepAwake.shared.setEnabled(on) }
    }
  }

  /// Applies what the bridge handed over (docs/desktop-settings-handoff.md), at launch and from the once-a-second look (`refreshNow`): the app
  /// already looks at the Talos home that often, a stat of one name costs nothing, and a file watch would have to be rebuilt every time the home
  /// moves. Not before setup and not with an unreadable desktop.json: the file waits where it is, and the first look after either ends applies it.
  func applyDesktopHandoff() {
    guard configured, !supervisor.status.configUnreadable else { return }
    let home = Self.talosHome(cfg: supervisor.currentConfig(), env: launchEnv)
    if DesktopSessionHandoff.isPending(talosHome: home) {
      supervisor.applySessionHandoff(talosHome: home) { [weak self] changed in
        if changed { Task { @MainActor in self?.configRevision += 1 } }
      }
    }
    guard DesktopHandoff.isPending(talosHome: home) else { return }
    DesktopHandoff.consume(talosHome: home) { key, on in setSwitch(key, on) }
    configRevision += 1
  }

  /// The compose hotkey, after setup (before it the hotkey lives in the app's own defaults: `HotkeyView`).
  func saveComposeHotkey(_ saved: String) { saveSetting { $0.hotkeys.compose = saved } }
  func saveCaptureHotkey(_ saved: String) { saveSetting { $0.hotkeys.capture = saved } }

  /// The launch command box (Mac settings → Session). Program and arguments only; see `LaunchEdit`.
  func editLaunchLine(_ text: String) -> LaunchEdit.Outcome {
    guard configured else { return .refused(SetupText.launchNeedsSetup) }
    guard !refusedForUnreadableConfig() else { return .refused(SupervisorNotice.configUnreadable) }
    let o = LaunchEdit.evaluate(text, against: configNow, home: NSHomeDirectory())
    if case .updated(let path, let args) = o {
      edit(
        { c in
          c.claudePath = path
          c.args = args
        }, bumpRevision: true)
    }
    return o
  }

  /// The permission mode picker (Mac settings → Session). The flag is replaced in the saved arguments; with `restart` a running agent
  /// is restarted cold in the same step (`Supervisor.changePermissionMode`). The owner has decided about a turn in progress by now
  /// (`PermissionModeSetting.followUp`). Nothing is saved or restarted for the mode already in force.
  @discardableResult
  func setPermissionMode(_ mode: PermissionMode, restart: Bool) -> PermissionModeSetting.Outcome {
    guard configured, !refusedForUnreadableConfig() else { return .unchanged }
    let o = PermissionModeSetting.evaluate(mode, against: configNow, addsChannelsFlag: true)
    guard case .updated = o else { return o }
    let go = restart && prepareToStart()
    if go { supervisor.startTicking() }
    edit(
      { $0.args = MainChannelFlag.ensured(PermissionModeSetting.applying(mode, to: $0.args)) }, bumpRevision: true,
      through: { [supervisor] _, done in supervisor.changePermissionMode(mode, restart: go, then: done) })
    return o
  }

  /// "Restart to apply": a cold restart of an agent that is up, decided again on the supervisor's queue (never starts a stopped one).
  func restartToApply() {
    guard prepareToStart() else { return }
    supervisor.startTicking()
    supervisor.restartColdIfLive()
  }

  /// Whether the agent is up and whether it is on a turn: what decides between saving, restarting and asking first.
  var permissionModeFollowUp: PermissionModeSetting.FollowUp {
    PermissionModeSetting.followUp(
      sessionUp: sessionIsUp, turnRunning: PermissionModeSetting.turnRunning(agentActivity: supervisor.status.agentActivity))
  }

  /// Adopt (4.7): read the live session that blocks us and pre-fill the config from it. Read-only. The reads run the owner's login
  /// shell (5 s limit) and `claude` (15 s limit) and wait on the supervisor's queue, so they run off the main thread; the window
  /// says "Looking…" meanwhile and a second click while one search runs does nothing.
  func findSessionToAdopt() {
    guard !adoptLooking else {
      adoptNote = AdoptLookup.looking  // one search at a time; the window still says so
      return
    }
    adoptLooking = true
    adopt = nil
    adoptNote = AdoptLookup.looking
    let lookup = adoptLookup
    let sup = supervisor
    let probe: SystemProbe = self.probe
    let cfg = configNow
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      let found = lookup(sup, probe, cfg)
      Task { @MainActor in
        guard let self else { return }
        self.adoptLooking = false
        self.adopt = found.plan
        self.adoptNote = found.note
      }
    }
  }

  /// The blocking half of "Find a running session". Never on the main thread.
  nonisolated static func lookForSession(supervisor: Supervisor, probe: SystemProbe, cfg: DesktopConfig) -> AdoptLookup {
    let found = SessionLookup.look(blockers: supervisor.takeoverBlockers(), claudePath: cfg.claudePath, probe: probe)
    return AdoptLookup(plan: found.plan, note: found.note)
  }

  func continueAdopt() {
    guard let plan = adopt else { return }
    let base = PreSetup.base(for: settledConfig(), configured: configured, store: store)
    guard commitSetup(plan.applied(to: base, home: NSHomeDirectory()), newInstall: false) else {
      adoptNote = SetupText.importNotSaved(path: Self.configPath)
      return
    }
    adopt = nil
    start()  // a cold start: re-runs the takeover check; the owner confirms the dialog once in the pane
  }
}

/// Lets main's supervisor ask for the worker groups without owning the manager.
final class WorkerBox: @unchecked Sendable {
  private let lock = NSLock()
  private var _manager: WorkerManager?
  var manager: WorkerManager? {
    get { lock.withLock { _manager } }
    set { lock.withLock { _manager = newValue } }
  }
  var groups: Set<Int32> { manager?.ownedGroups ?? [] }
}

/// The Needs-you popup asks the box, so it follows a manager that was replaced; with none, there is nothing to offer.
extension WorkerBox: NeedsYouPopupSource {
  func popupOffers() -> [NeedsYouPopupItem] { manager?.popupOffers() ?? [] }
  func popupAnswer(
    thread: String, dialogId: String, action: NeedsYouPopupAction, completion: @escaping @Sendable (PopupAnswerResult) -> Void
  ) {
    guard let m = manager else { return completion(.nothing(.notOffered)) }
    m.popupAnswer(thread: thread, dialogId: dialogId, action: action, completion: completion)
  }
}

/// What "Find a running session" found: the plan to show, or nil with the reason in `note`.
struct AdoptLookup: Sendable, Equatable {
  static let looking = "Looking for a running session…"
  var plan: AdoptPlan?
  var note: String
}
