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
  /// The update's own limit; with the installer's 600 s the worst case is 15 minutes, twice that behind a Mac's proxy that never answers.
  public var updateTimeout: Double = 300
  /// The program desktop.json names when it is neither "auto" nor a spelling the installer can reach (`~/.local/bin/claude`): the app
  /// checks that program and changes nothing, since an install into ~/.local/bin would never be the one that is checked. nil = Talos looks
  /// after Claude Code.
  public var namedProgram: String?
  /// One update or install at a time on this Mac: an exclusive `flock` on this file, taken for the whole `ensure`, so a second caller
  /// (a Retry, another window, another copy of the app) waits, then checks again and finds the first one's result. nil: no lock (tests).
  public var lockPath: String?
  /// How long a second caller waits for the lock: the update's and the installer's limits and a little more.
  public var lockWait: Double = 1900
  /// `flock(fd, operation)`'s result: 0, or the errno it set (a test hands in a fake).
  public var tryFlock: @Sendable (Int32, Int32) -> Int32 = { fd, op in flock(fd, op) == 0 ? 0 : errno }

  public init(
    env: [String: String], claudePath: String, home: String, installer: ClaudeInstaller?, lockPath: String? = nil,
    log: @escaping @Sendable (String) -> Void = { _ in },
    isExecutable: @escaping @Sendable (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
  ) {
    self.log = log
    self.lockPath = lockPath
    let program = PathUtil.expandTilde(claudePath, home: home)
    let local = (env["HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? home) + "/.local/bin/claude"
    namedProgram = claudePath == "auto" || program == "claude" || program == local ? nil : program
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
    run = { argv, limit in MacProxy.eitherWay(env) { ProcessRunner.run(argv, env: ClaudeInstaller.minimalEnv($0), timeout: limit, killGroup: true) } }
  }

  /// Built from the supervisor's own start environment and config (the same `launchEnv` and `claude_path` a start of Main uses).
  public init(supervisor: Supervisor, installer: ClaudeInstaller?, lockPath: String? = nil, log: @escaping @Sendable (String) -> Void = { _ in }) {
    let ctx = supervisor.mainClaudeContext()
    self.init(
      env: ctx.env, claudePath: supervisor.currentConfig().claudePath, home: ctx.env["HOME"] ?? NSHomeDirectory(), installer: installer,
      lockPath: lockPath, log: log)
  }

  /// nil: Claude Code is there and new enough. Otherwise what to tell the owner (plain words, for Retry). `say` gets the progress line
  /// for the setup window. A minimum that could not be read is a failure: nothing is judged against a number nobody knows.
  public func ensure(minimum: String?, say: @Sendable (String) -> Void) -> String? {
    guard let release = acquireLock(say: say) else {
      log("claude check: another update held the lock for \(Int(lockWait)) s")
      return ClaudeCodeUpgrade.busy
    }
    defer { release() }
    return check(minimum: minimum, say: say)
  }

  /// First setup, while Talos's code still loads: installs Claude Code when there is none, with the same installer and under the same lock.
  /// Nothing is judged or updated here; `ensure` does that as soon as the code says which version it needs, and tries again what failed here.
  /// true: it was missing and is there now.
  public func installMissing() -> Bool {
    guard namedProgram == nil, let install, findClaude() == nil, let release = acquireLock(say: { _ in }) else { return false }
    defer { release() }
    guard findClaude() == nil else { return false }
    if let why = install() {
      log("claude install while Talos loads: \(why)")
      return false
    }
    return findClaude().flatMap { versionOf($0) } != nil
  }

  /// Takes the lock (waiting for another holder, with one line to the window); the closure that gives it back. A lock file that cannot
  /// be made leaves the check running unlocked (said in the log). nil: the wait ran out. The holder's end, a crash included, frees it.
  private func acquireLock(say: @Sendable (String) -> Void) -> (() -> Void)? {
    guard let lockPath else { return {} }
    try? FileManager.default.createDirectory(atPath: (lockPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    let fd = open(lockPath, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
    guard fd >= 0 else {
      log("claude check: could not open \(lockPath), running without the lock")
      return {}
    }
    var err = tryFlock(fd, LOCK_EX | LOCK_NB)
    if err == EWOULDBLOCK {  // another run holds it: wait for it (and only for that)
      say(ClaudeCodeUpgrade.waiting)
      let until = Date().addingTimeInterval(lockWait)
      while err == EWOULDBLOCK {
        if Date() >= until {
          close(fd)
          return nil
        }
        usleep(200_000)
        err = tryFlock(fd, LOCK_EX | LOCK_NB)
      }
    }
    if err != 0 {
      // this folder cannot lock (a network or odd file system): the check goes on without the lock, as when the file cannot be opened.
      // Blocking setup on a lock that can never be taken would be worse than the rare race the lock prevents.
      log("claude check: locking \(lockPath) failed (errno \(err)), running without the lock")
      close(fd)
      return {}
    }
    return {
      flock(fd, LOCK_UN)
      close(fd)
    }
  }

  private func check(minimum: String?, say: @Sendable (String) -> Void) -> String? {
    guard let minimum else {
      log("claude check: the minimum version could not be read from this Talos's code")
      return ClaudeCodeUpgrade.minimumUnreadable
    }
    var path = findClaude()
    var version = path.flatMap { versionOf($0) }
    var plan = ClaudeCodeUpgrade.plan(found: path != nil, version: version, minimum: minimum)
    if plan == .nothing { return nil }
    if let named = namedProgram {
      // the owner chose this program: no update, no install; the sentence says so once, and Retry only looks again
      log("claude check: \(named) is \(path == nil ? "missing" : "too old or unreadable"); nothing is changed for a named program")
      guard path != nil else { return ClaudeCodeUpgrade.namedMissing(named) }
      return version.map { ClaudeCodeUpgrade.namedTooOld(named, version: $0, minimum: minimum) } ?? ClaudeCodeUpgrade.namedUnreadable(named)
    }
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
