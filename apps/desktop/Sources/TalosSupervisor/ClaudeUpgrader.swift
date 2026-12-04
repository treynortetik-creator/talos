import Foundation
import TalosDesktopCore

/// Makes sure the Claude Code the agent will launch is there and new enough, with no Terminal and no question: too old runs that same
/// program's `claude update`; missing, or an update that failed or left it old, runs the app's own Claude Code installer
/// (`ClaudeInstaller`: the pinned script inside the signed app, into ~/.local/bin). The program is found by `MainClaude` in the
/// supervisor's own launch environment, the code a start uses. Every command is an argv (never a shell) with a time limit that ends the
/// whole process group, and the version is read again after each step. What the programs said goes to `log`, never to the owner.
/// Blocking; call off the main thread.
public struct ClaudeUpgrader: Sendable {
  /// The `claude` Main would run. nil when none.
  public var findClaude: @Sendable () -> String?
  /// `claude --version` of that program, parsed. nil when it ran and said no number, or did not run.
  public var versionOf: @Sendable (String) -> String?
  /// Runs an argv with a time limit (a test hands in a fake).
  public var run: @Sendable ([String], Double) -> RunResult
  /// Runs the installer: nil result = installed, else what to tell the owner (plain). nil when this build has none.
  public var install: (@Sendable () -> String?)?
  public var log: @Sendable (String) -> Void = { _ in }
  /// The update's own limit; with the installer's 600 s the worst case is 15 minutes.
  public var updateTimeout: Double = 300

  public init(
    env: [String: String], claudePath: String, home: String, installer: ClaudeInstaller?, log: @escaping @Sendable (String) -> Void = { _ in },
    isExecutable: @escaping @Sendable (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
  ) {
    self.log = log
    if var installer {
      installer.log = log
      let i = installer
      install = { @Sendable () -> String? in i.run() }
    } else {
      install = nil
    }
    findClaude = { MainClaude.find(claudePath: claudePath, home: home, env: env, isExecutable: isExecutable) }
    versionOf = { path in
      let r = ProcessRunner.run([path, "--version"], env: env, timeout: 15, killGroup: true)
      return r.ok ? PrereqPlan.version("claude", output: r.out) : nil
    }
    run = { argv, limit in ProcessRunner.run(argv, env: ClaudeInstaller.minimalEnv(env), timeout: limit, killGroup: true) }
  }

  /// Built from the supervisor's own start environment and config (the same `launchEnv` and `claude_path` a start of Main uses).
  public init(supervisor: Supervisor, installer: ClaudeInstaller?, log: @escaping @Sendable (String) -> Void = { _ in }) {
    let ctx = supervisor.mainClaudeContext()
    self.init(
      env: ctx.env, claudePath: supervisor.currentConfig().claudePath, home: ctx.env["HOME"] ?? NSHomeDirectory(), installer: installer, log: log)
  }

  /// nil: Claude Code is there and new enough. Otherwise what to tell the owner (plain words, for Retry). `say` gets the progress line
  /// for the setup window. A minimum that could not be read is a failure: nothing is judged against a number nobody knows.
  public func ensure(minimum: String?, say: @Sendable (String) -> Void) -> String? {
    guard let minimum else {
      log("claude check: the minimum version could not be read from this Talos's code")
      return ClaudeCodeUpgrade.minimumUnreadable
    }
    var path = findClaude()
    var version = path.flatMap { versionOf($0) }
    var plan = ClaudeCodeUpgrade.plan(found: path != nil, version: version, minimum: minimum)
    if plan == .nothing { return nil }
    if plan == .update, let current = path {
      say(ClaudeCodeUpgrade.updating(from: version, minimum: minimum))
      let r = run([current, "update"], updateTimeout)
      if r.timedOut { log("claude update: stopped after \(Int(updateTimeout)) s") } else if !r.ok { log("claude update: exit \(r.status): \(CloneProvisioner.said(r))") }
      path = findClaude()
      version = path.flatMap { versionOf($0) }
      plan = ClaudeCodeUpgrade.plan(found: path != nil, version: version, minimum: minimum)
      if plan == .nothing { return nil }
    }
    // missing, or the update did not do it: Anthropic's installer, the app's own pinned copy
    say(ClaudeCodeUpgrade.installing)
    guard let install else {
      log("claude install: no installer in this build")
      return ClaudeCodeUpgrade.failed
    }
    if let failure = install() { return failure }
    // read again what Main will launch (the same lookup, ~/.local/bin first)
    guard let now = findClaude(), let v = versionOf(now) else {
      log("claude install: finished, but the version could not be read")
      return ClaudeCodeUpgrade.failed
    }
    if ClaudeCodeUpgrade.isOlder(v, than: minimum) == true { return ClaudeCodeUpgrade.stillOld(v, minimum: minimum) }
    return nil
  }
}
