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

  /// What the work uses; a test replaces them. All run off the main thread.
  var resolve: @Sendable (DesktopConfig) -> TalosAppCLI.Resolved? = { TalosAppCLI.resolve(config: $0) }
  var run: SuperviseAgentRunner.Run = SuperviseAgentRunner.realRun
  var userHome = NSHomeDirectory()

  /// Writes supervisor.json for `home` when it needs it, then asks `talos-app supervise launchd install`. Once per home per launch; safe
  /// to call again. Nothing here waits on the main thread.
  func turnOn(config: DesktopConfig, home rawHome: String) {
    // an absolute home, `~` resolved: the install (--app) compares it with the app's own home and a `~` spelling would never match
    let home = SuperviseAgent.expandedHome(rawHome, userHome: userHome)
    guard requestedHome != home else { return }
    requestedHome = home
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
    startPolling()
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
      }
    }
  }
}

extension SupervisorController {
  /// Turns the background helper on for the app's Talos home. Only for a set-up Talos (the agent folder is configured), like the updater.
  func startSuperviseAgent() {
    guard configured, !supervisor.status.configUnreadable else { return }
    let cfg = supervisor.currentConfig()
    SuperviseAgentHost.shared.turnOn(config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv))
  }
}
