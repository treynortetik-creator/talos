import Foundation
import TalosDesktopCore
import TalosSupervisor

/// The background helper's wiring: turned on once Talos is set up (the agent folder is configured), kept by asking the same install
/// again at every launch (it rewrites the plist only when its contents differ), and shown as one line in the menu. Reset/uninstall: the
/// app has no such path today, so `turnOff` is the named seam and nothing calls it yet.
@MainActor
final class SuperviseAgentHost: ObservableObject {
  static let shared = SuperviseAgentHost()

  @Published private(set) var state: SuperviseAgent.State = .notLoaded
  /// The last thing that went wrong: the menu shows its first line under the state (`SuperviseAgent.menuLines`), the log all of it.
  @Published private(set) var lastProblem = ""
  private var requestedHome: String?
  private var timer: Timer?
  private var tracker = SuperviseAgent.RestartTracker()
  /// The app's CURRENT config and Talos home, read at each poll (the agent folder can change after the first launch ask).
  private var current: (@MainActor () -> (DesktopConfig, String)?)?

  /// What the work uses; a test replaces them. All run off the main thread.
  var resolve: @Sendable (DesktopConfig) -> TalosAppCLI.Resolved? = { TalosAppCLI.resolve(config: $0) }
  var run: SuperviseAgentRunner.Run = SuperviseAgentRunner.realRun
  var userHome = NSHomeDirectory()

  /// Writes supervisor.json for `home` when it needs it, then asks `talos-app supervise launchd install`. Once per home per launch; safe
  /// to call again. Nothing here waits on the main thread.
  func turnOn(config: DesktopConfig, home rawHome: String, current: (@MainActor () -> (DesktopConfig, String)?)? = nil) {
    // an absolute home, `~` resolved: the install (--app) compares it with the app's own home and a `~` spelling would never match
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    guard requestedHome != home else { return }
    requestedHome = home
    self.current = current
    ask(config: config, home: home)
    startPolling()
  }

  /// One install (it kickstarts a loaded helper with no process); the launch asks once, and the poll asks again for a dead helper.
  private func ask(config: DesktopConfig, home: String) {
    tracker.asked(at: Date())
    let run = run, resolve = resolve, userHome = userHome
    Task.detached { [weak self] in
      let settings = SuperviseAgentRunner.ensureSettings(home: home, agentDir: config.expandedAgentDir(home: userHome), userHome: userHome)
      var problem = settings.ok ? "" : settings.note
      if settings.ok {
        if let r = resolve(config) {
          let out = SuperviseAgentRunner.run(arguments: SuperviseAgent.installArguments, command: r.command, env: r.env, home: home, via: run)
          if !out.ok { problem = out.note }
        } else {
          problem = "talos-app was not found"
        }
      }
      let now = SuperviseAgentRunner.state(via: run)
      await MainActor.run { self?.finish(problem: problem, state: now) }
    }
  }

  /// Test seam (#1277 R1-5): stops the poll and forgets the home, so nothing fires the real install after a scratch suite ends.
  func resetForTests() {
    timer?.invalidate()
    timer = nil
    requestedHome = nil
    current = nil
    tracker = SuperviseAgent.RestartTracker()
  }

  /// The seam for reset/uninstall: boots the agent out and removes its plist. Not called from anywhere yet.
  func turnOff(config: DesktopConfig, home rawHome: String) {
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    let run = run, resolve = resolve
    requestedHome = nil
    Task.detached { [weak self] in
      guard let r = resolve(config) else { return }
      let out = SuperviseAgentRunner.run(arguments: SuperviseAgent.offArguments, command: r.command, env: r.env, home: home, via: run)
      let now = SuperviseAgentRunner.state(via: run)
      await MainActor.run { self?.finish(problem: out.ok ? "" : out.note, state: now) }
    }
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
