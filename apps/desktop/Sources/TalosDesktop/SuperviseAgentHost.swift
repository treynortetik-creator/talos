import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor

/// The background helper's wiring: turned on once Talos is set up (the agent folder is configured), kept by asking the same install
/// again at every launch (it rewrites the plist only when its contents differ), and shown as one line in the menu. `turnOff` is for "Remove
/// Talos from this Mac".
@MainActor
final class SuperviseAgentHost: ObservableObject {
  static let shared = SuperviseAgentHost()

  @Published private(set) var state: SuperviseAgent.State = .notLoaded
  /// The last thing that went wrong: the menu shows its first line under the state (`SuperviseAgent.menuLines`), the log all of it.
  @Published private(set) var lastProblem = ""
  private var requestedHome: String?
  /// #1393 R1-2: the install now running, if any. One at a time per host: a second ask awaits this one and gets its result.
  private var installInFlight: Task<String, Never>?
  private var timer: Timer?
  private var tracker = SuperviseAgent.RestartTracker()
  /// The app's CURRENT config and Talos home, read at each poll (the agent folder can change after the first launch ask).
  private var current: (@MainActor () -> (DesktopConfig, String)?)?

  /// What the work uses; a test replaces them. All run off the main thread.
  var resolve: @Sendable (DesktopConfig) -> TalosAppCLI.Resolved? = { TalosAppCLI.resolve(config: $0) }
  var run: SuperviseAgentRunner.Run = SuperviseAgentRunner.realRun
  var userHome = NSHomeDirectory()
  /// #1487: runs a start under a pty, for the owner's own press (a test replaces it, as it does `run`). See `SuperviseAgentHost+Press.swift`.
  var ownerRun: SuperviseAgentRunner.Run = SuperviseAgentHost.ptyRun
  /// The proof of the last real press, until a start spends it or it goes stale; the clock is the system uptime (the events' own).
  var ownerPress: OwnerPress.Proof?
  /// Reads an event's source fields; a test hands in the hardware's, as a built event has our own pid.
  var eventSource: (NSEvent) -> (pid: Int64, state: Int64) = SuperviseAgentHost.cgEventSource
  /// #1393 R1-3/R2-1: up only inside one `PressCarry.begin` call (synchronous, main actor), so only that start's own ask can spend it.
  var carriedPress = false
  var pressClock: @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }

  /// Writes supervisor.json for `home` when it needs it, then asks `talos-app supervise launchd install`. Once per home per launch; safe
  /// to call again. Nothing here waits on the main thread.
  func turnOn(config: DesktopConfig, home rawHome: String, current: (@MainActor () -> (DesktopConfig, String)?)? = nil) {
    // an absolute home, `~` resolved: the install (--app) compares it with the app's own home and a `~` spelling would never match
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    guard requestedHome != home else { return }
    requestedHome = home
    self.current = current
    launchInstall.begin()
    ask(config: config, home: home)
    startPolling()
  }

  /// One install (it kickstarts a loaded helper with no process); the launch asks once, and the poll asks again for a dead helper.
  private func ask(config: DesktopConfig, home: String) {
    let hold = launchInstall
    launchAsk = Task { [weak self] in
      _ = await self?.install(config: config, home: home)
      hold.end()
    }
  }

  /// #2428: the updater's kickstart waits while this launch's install may be moving the job.
  let launchInstall = HelperInstallHold()

  /// The launch's install ask, so a start that follows it waits for it (#1655): a plist reload restarts the helper, and its new supervisor
  /// drops a control request that was waiting.
  private var launchAsk: Task<Void, Never>?
  func whenInstalled() async {
    await launchAsk?.value
    _ = await installInFlight?.value
  }

  /// #1393: the install, asked and taken in. Returns the problem it left ("" when it went through). One install at a time (R1-2): the
  /// launch ask, the poll, Start again, Replace and the menu button that come while one runs wait for it and share its result, so
  /// none starts on the half-done state of another.
  private func install(config: DesktopConfig, home: String) async -> String {
    
    if let running = installInFlight { return await running.value }
    let task = Task { await self.runInstall(config: config, home: home) }
    installInFlight = task
    return await task.value
  }

  private func runInstall(config: DesktopConfig, home: String) async -> String {
    defer { installInFlight = nil }
    tracker.asked(at: Date())
    let run = run, resolve = resolve, userHome = userHome
    let (problem, _, now) = await Task.detached { () -> (String, String, SuperviseAgent.State) in
      let settings = SuperviseAgentRunner.ensureSettings(home: home, agentDir: config.expandedAgentDir(home: userHome), userHome: userHome)
      var problem = settings.ok ? "" : settings.note
      var output = ""
      if settings.ok {
        if let r = resolve(config) {
          let out = SuperviseAgentRunner.run(arguments: SuperviseAgent.installArguments, command: r.command, env: r.env, home: home, via: run)
          if out.ok { output = out.note } else { problem = out.note }
        } else {
          problem = "talos-app was not found"
        }
      }
      return (problem, output, SuperviseAgentRunner.state(via: run))
    }.value
    finish(problem: problem, state: now)
    return problem
  }

  /// #1393: asks the install again for `home` whatever came before: forgets that this home was asked and what the tracker counted, then
  /// installs (the `--app` install replaces an older kit's helper itself) and keeps the poll going. Returns the problem it left.
  @discardableResult
  func retryInstall(config: DesktopConfig, home rawHome: String) async -> String {
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    requestedHome = nil
    tracker = SuperviseAgent.RestartTracker()
    requestedHome = home
    startPolling()
    return await install(config: config, home: home)
  }

  /// #1467: the owner's Stop was sent to the helper for SDK Main, and has not come back. `sdkStopAsked`: it did go through, so Main
  /// is stopped once its host no longer names a live process. A stop that failed holds nothing: the quit cannot do better.
  private(set) var sdkStopOutstanding = false
  private(set) var sdkStopAsked = false
  /// #1865: the owner's "Quit and stop" has asked for SDK Main's stop and the app has not quit yet. Menu and window say one thing while it
  /// lasts: stopping (no "running", no Start, no Restart). Only the SDK quit-stop sets it; a pane quit never does.
  @Published private(set) var quitStopping = false

  /// Sends `talos-app supervise stop` for `home` (the same word the terminal command writes), off the main thread. The helper honours it
  /// like any owner Stop: Main stops and stays stopped, so the helper's restart loop does not bring it back.
  func askToStopSdkMain(config: DesktopConfig, home rawHome: String) {
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    sdkStopOutstanding = true
    sdkStopAsked = false
    quitStopping = true
    let run = run, resolve = resolve
    Task.detached { [weak self] in
      var ok = false
      if let r = resolve(config) {
        let out = SuperviseAgentRunner.run(
          arguments: SuperviseAgent.quitStopArguments, command: r.command, env: r.env, home: home, timeout: 30, via: run)
        ok = out.ok
        if !ok { DesktopLog.setup("background helper: the stop was not taken: \(out.note)") }
      } else {
        DesktopLog.setup("background helper: the stop was not sent, talos-app was not found")
      }
      // A run-loop block, not `MainActor.run`: a modal loop nested inside a main-queue callout never drains the main queue (what a
      // main-actor hop waits on), so the reply would not arrive and the quit would hold for its whole limit (#1865). Shown in tests;
      // whether the real menu-bar quit is such a callout is not shown (FOLLOWUPS: HELD-QUIT-REAL-APP-CAUSE).
      RunLoop.main.perform(inModes: [.common]) {
        MainActor.assumeIsolated {
          self?.sdkStopOutstanding = false
          self?.sdkStopAsked = ok
        }
      }
    }
  }

  /// "My agent now"'s Stop is on its way to the helper.
  @Published private(set) var stopping = false

  /// The person's plain Stop, which quits nothing: `talos-app supervise stop` for `home`. The helper keeps it on file, so the agent stays off,
  /// also after a restart of the Mac, until somebody starts it. Not `askToStopSdkMain`: that one means the app is quitting, and its stop is
  /// lifted when Talos opens again. `done` hears whether the stop was taken.
  func stopSdkMain(config: DesktopConfig, home rawHome: String, done: @escaping @MainActor (_ ok: Bool) -> Void) {
    guard !stopping else { return }
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    stopping = true
    let run = run, resolve = resolve
    Task.detached { [weak self] in
      let out = resolve(config).map {
        SuperviseAgentRunner.run(arguments: SuperviseAgent.stopArguments, command: $0.command, env: $0.env, home: home, timeout: 30, via: run)
      }
      let ok = out?.ok == true
      if !ok { DesktopLog.setup("background helper: the stop was not taken: \(out?.note ?? "talos-app was not found")") }
      await MainActor.run {
        self?.stopping = false
        done(ok)
      }
    }
  }

  /// Sends `talos-app supervise start` for `home` (the same word the terminal command writes), off the main thread; `done` hears whether it
  /// went through, on the main actor. Only an owner's press asks this, never the poll above (#1432).
  func askToStartSdkMain(config: DesktopConfig, home rawHome: String, asOwner: Bool = false, done: @escaping @MainActor (_ ok: Bool, _ note: String) -> Void) {
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    // #1487: a fresh proof of the owner's own press runs the start under a pty (the CLI then takes it for the owner at a terminal);
    // without one it runs as it always did, with no tty. The proof is spent here, on the main actor, by this one start.
    let press = takeOwnerPress() || asOwner
    let run = press ? ownerRun : run, resolve = resolve
    let gap = startRetryGap, attempts = startRetryAttempts
    Task.detached {
      var ok = false, note = "talos-app was not found"
      if let resolved = resolve(config) {
        let r = press ? TalosAppCLI.Resolved(command: resolved.command, env: OwnerPress.childEnv(resolved.env)) : resolved
        // a helper that holds no lock yet (the first run asks while its install still goes) is asked again, quietly, a few times
        for attempt in 1...max(1, attempts) {
          let out = SuperviseAgentRunner.run(
            arguments: SuperviseAgent.startArguments, command: r.command, env: r.env, home: home, timeout: 30, via: run)
          ok = out.ok
          note = out.note
          if ok || !SuperviseAgent.hasLine(note, startingWith: SuperviseAgent.noSupervisorLine) || attempt == max(1, attempts) { break }
          try? await Task.sleep(nanoseconds: UInt64(gap * 1_000_000_000))
        }
        if !ok { DesktopLog.setup("background helper: the start was not taken: \(note)") }
      } else {
        DesktopLog.setup("background helper: the start was not sent, talos-app was not found")
      }
      await MainActor.run { done(ok, note) }
    }
  }

  /// How long a start waits for a helper that holds no lock yet (#1432 R1-2): the first run asks while the install is still going.
  var startRetryGap: TimeInterval = 2
  var startRetryAttempts = 8

  /// Test seam (#1277 R1-5): stops the poll and forgets the home, so nothing fires the real install after a scratch suite ends.
  func resetForTests() {
    timer?.invalidate()
    timer = nil
    requestedHome = nil
    current = nil
    installInFlight = nil
    carriedPress = false
    tracker = SuperviseAgent.RestartTracker()
    sdkStopOutstanding = false
    sdkStopAsked = false
    quitStopping = false
    stopping = false
    launchAsk = nil
    launchInstall.end()
    ownerPress = nil
    pressClock = { ProcessInfo.processInfo.systemUptime }
  }

  /// "Remove Talos from this Mac": the helper stops and leaves the login items, and so do Talos's scheduler and a Talos server on this Mac.
  /// Nothing asks for the helper again until the app is opened again. The log says what is still on.
  func turnOff(config: DesktopConfig, home rawHome: String, moved: Bool = false) async -> RemoveTalos.Outcome {
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    timer?.invalidate()
    timer = nil
    await whenInstalled()  // an install still under way would load it again
    let run = run, resolve = resolve
    let arguments = SuperviseAgent.offArguments + (moved ? [SuperviseAgent.movedFlag] : [])
    let (problem, now) = await Task.detached { () -> (String, SuperviseAgent.State) in
      var problem = "talos-app was not found"
      if let r = resolve(config) {
        let out = SuperviseAgentRunner.run(arguments: arguments, command: r.command, env: r.env, home: home, via: run)
        problem = out.ok ? "" : out.note
      }
      return (problem, SuperviseAgentRunner.state(via: run))
    }.value
    finish(problem: problem, state: now)
    if SuperviseAgent.onlyForeignHelper(problem) { return .foreignHelper }
    if problem.isEmpty, now == .notLoaded { return .off }
    DesktopLog.setup("remove Talos: something is still on; background helper: \(now); \(problem.isEmpty ? "the command said all is off" : problem)")
    return .stillOn
  }

  /// `talos-app schedules on`: what "Turn on" in Schedules does. True when they are on.
  func turnSchedulesOn(config: DesktopConfig, home rawHome: String) async -> Bool {
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    let run = run, resolve = resolve
    let out = await Task.detached {
      resolve(config).map { SuperviseAgentRunner.run(arguments: SuperviseAgent.schedulesOnArguments, command: $0.command, env: $0.env, home: home, via: run) }
    }.value
    if out?.ok != true { DesktopLog.setup("schedules on: \(out?.note ?? "talos-app was not found")") }
    return out?.ok == true
  }

  private func finish(problem: String, state: SuperviseAgent.State) {
    tracker.result(state)
    if tracker.backedOff { DesktopLog.setup("background helper: still not running after \(tracker.failures) restarts; asking again every 15 minutes") }
    lastProblem = problem
    if !problem.isEmpty { DesktopLog.setup("background helper: \(problem)") }
    if self.state != state { self.state = state }
  }

  private func startPolling() {
    guard timer == nil else { return }
    // Default mode on purpose (#1865): the poll may start the helper again, which must not happen while a quit is held.
    timer = Timer.scheduledTimer(withTimeInterval: 20, repeats: true) { [weak self] _ in
      Task { @MainActor in
        guard let self else { return }
        let run = self.run
        let now = await Task.detached { SuperviseAgentRunner.state(via: run) }.value
        if self.state != now { self.state = now }
        // #1277: a helper that died and was not brought back (launchd leaves a clean exit alone) is started again from here, with the
        // app's CURRENT config and home, also while Main is owner-stopped; it backs off after repeated failures (RestartTracker)
        if self.tracker.shouldAsk(state: now, now: Date()), let (cfg, home) = self.current?() {
          self.requestedHome = home
          self.ask(config: cfg, home: home)
        }
      }
    }
  }
}

extension SupervisorController {
  /// Turns the background helper on for the app's Talos home. Only for a set-up Talos (the agent folder is configured), like the updater.
  func startSuperviseAgent() {
    guard configured, !supervisor.status.configUnreadable else { return }
    let cfg = supervisor.currentConfig()
    SuperviseAgentHost.shared.turnOn(
      config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv),
      current: { [weak self] in
        guard let self else { return nil }
        let c = self.supervisor.currentConfig()
        return (c, SuperviseAgent.expandedHome(Self.talosHome(cfg: c, env: self.launchEnv), userHome: NSHomeDirectory()))
      })
  }
}

extension SupervisorController {
  /// #1393: asks the helper's install again for the app's Talos home (Start again, and "Fix it"). Returns the
  /// problem it left, "" when none. Only for a set-up Talos, like `startSuperviseAgent`.
  @discardableResult
  func retrySuperviseAgent() async -> String {
    guard configured, !supervisor.status.configUnreadable else { return "" }
    let cfg = supervisor.currentConfig()
    return await SuperviseAgentHost.shared.retryInstall(config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv))
  }
}

extension SupervisorController {
  /// "Quit and stop" with Main on the SDK, or on its way there or back: the stop goes to the background helper too (#1467). A plain
  /// quit never does (QuitPlan.stopsSdkMain, #1555).
  func stopSdkMainThroughHelper() {
    guard QuitPlan.stopsSdkMain(stopRequested: QuitCoordinator.shared.stopRequested, onSdk: agentPlace.stopsHelper) else { return }
    let cfg = supervisor.currentConfig()
    SuperviseAgentHost.shared.askToStopSdkMain(config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv))
  }

  /// #1655: at launch, starts SDK Main again when the marker holding it off says the app's own "Quit and stop" wrote it and "Start Talos
  /// when Talos opens" is on; any other Stop stands. It runs after the helper's install ask (a reload would drop the request), and counts as
  /// done only when the marker is gone: a start the helper did not take is sent again (3 tries). The marker is the whole memory.
  /// An agent that runs in its window ends an older Stop of the helper too (`endOldStopInWindow`).
  func startSdkMainAfterQuitStop(relaunch: Bool, tries: Int = 3, poll: Double = 0.5, wait: Double = 12) async {
    await SuperviseAgentHost.shared.whenInstalled()
    let cfg = supervisor.currentConfig()
    let marker = SuperviseAgent.expandedHome(Self.talosHome(cfg: cfg, env: launchEnv), userHome: NSHomeDirectory()) + "/" + SdkMainStop.stopMarkerFile
    for _ in 0..<max(1, tries) {
      guard QuitStopMemory.liftsOnLaunch(
        marker: FileManager.default.contents(atPath: marker), startOnOpen: cfg.startSessionOnLaunch, relaunch: relaunch, onSdk: mainOnSdkNow)
      else { return await endOldStopInWindow(marker: marker, tries: tries, poll: poll, wait: wait) }
      // one send at a time: the next try starts only when this one has answered (its retries for a helper not yet up take a while)
      await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in startSdkMainThroughHelper(asOwner: true) { done.resume() } }
      var left = wait
      while left > 0, FileManager.default.fileExists(atPath: marker) {
        try? await Task.sleep(nanoseconds: UInt64(poll * 1_000_000_000))
        left -= poll
      }
      if !FileManager.default.fileExists(atPath: marker) { return }
    }
  }

  /// The agent of this launch runs in its window, or comes up there within `wait` for each try: the helper's start then only takes its old Stop away.
  private func endOldStopInWindow(marker: String, tries: Int, poll: Double, wait: Double) async {
    var left = wait * Double(max(1, tries)), sent = 0
    while left > 0, sent < max(1, tries), SdkMainStop.ownerStopMarker(FileManager.default.contents(atPath: marker)) {
      let now = supervisor.status
      let up: Bool
      switch now.phase {
      case .starting, .running, .cleaningUp, .waitingToRestart: up = true
      default: up = false  // `.stopping` too: a Stop pressed right now is no old one
      }
      if QuitStopMemory.isOverInWindow(
        marker: FileManager.default.contents(atPath: marker), windowUp: up, fellBack: now.mainFellBack)
      {
        sent += 1
        let cfg = supervisor.currentConfig()
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
          SuperviseAgentHost.shared.askToStartSdkMain(config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv), asOwner: true) { _, _ in done.resume() }
        }
      }
      try? await Task.sleep(nanoseconds: UInt64(poll * 1_000_000_000))
      left -= poll
    }
  }

  /// The stop sent to the helper is still being taken, or was taken and SDK Main's host still names a live process. The host's own file is read
  /// now rather than the model's copy of the supervisor's status: that copy is fed by timers, and until #1865 they ran in the default run-loop
  /// mode only, so a held quit (AppKit's modal loop) froze it and the quit waited out its whole limit. The timers are `.common` now; the file
  /// is still the more direct signal.
  var sdkStopStillHolds: Bool {
    let h = SuperviseAgentHost.shared
    return h.sdkStopOutstanding || (h.sdkStopAsked && MainSdkLive.running(FileManager.default.contents(atPath: workersHome + "/" + MainSdkLive.file), nowMs: Date().timeIntervalSince1970 * 1000))
  }
}
