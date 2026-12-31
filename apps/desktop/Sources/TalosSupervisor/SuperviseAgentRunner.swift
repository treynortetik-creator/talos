import Foundation
import TalosDesktopCore

/// Runs the parts of the background helper that touch the machine: `talos-app supervise launchd install|off`, `launchctl print`, and
/// writing `supervisor.json` in the app's Talos home. Everything blocks: call it off the main thread. `launchctl` is injected, so a test
/// never reaches the real one.
public enum SuperviseAgentRunner {
  public typealias Run = @Sendable (_ argv: [String], _ env: [String: String]?, _ timeout: Double) -> RunResult
  public static let realRun: Run = { argv, env, timeout in ProcessRunner.run(argv, env: env, timeout: timeout, killGroup: true) }

  public struct Outcome: Equatable, Sendable {
    public var ok: Bool
    public var note: String
    /// The call hit its time limit: what it did is unknown (a kickstart may still be finishing the helper's slow quit).
    public var timedOut = false
  }

  /// Writes `supervisor.json` when it needs `agent_dir` or `claude_path` (private, mode 600, through a temp file in the same folder).
  public static func ensureSettings(home: String, agentDir: String, userHome: String) -> Outcome {
    let path = home + "/supervisor.json"
    let fm = FileManager.default
    let existing = fm.contents(atPath: path)
    switch SuperviseAgent.settings(existing: existing, agentDir: agentDir, userHome: userHome) {
    case .none: return Outcome(ok: true, note: "")
    case .unreadable: return Outcome(ok: false, note: "supervisor.json is not a JSON object; left as it is")
    case .write(let data):
      do {
        try fm.createDirectory(atPath: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tmp = path + ".\(ProcessInfo.processInfo.processIdentifier).tmp"
        guard fm.createFile(atPath: tmp, contents: data, attributes: [.posixPermissions: 0o600]) else {
          return Outcome(ok: false, note: "could not write supervisor.json")
        }
        _ = try fm.replaceItemAt(URL(fileURLWithPath: path), withItemAt: URL(fileURLWithPath: tmp))
        return Outcome(ok: true, note: "")
      } catch { return Outcome(ok: false, note: "could not write supervisor.json: \(error.localizedDescription)") }
    }
  }

  /// `talos-app supervise launchd <install|off>` for `home`. `command` is how to start `talos-app`, `env` the login environment the
  /// other `talos-app` calls use; the session markers are scrubbed and TALOS_APP_HOME is the app's own home, whatever the env says.
  public static func run(arguments: [String], command: [String], env: [String: String], home: String, timeout: Double = 120, via run: Run = realRun) -> Outcome {
    var e = ClaudeEnvScrub.scrub(env)
    e["TALOS_APP_HOME"] = home
    let r = run(command + arguments, e, timeout)
    if r.ok { return Outcome(ok: true, note: r.out.trimmingCharacters(in: .whitespacesAndNewlines)) }
    let why = (r.timedOut ? "timed out" : r.err.trimmingCharacters(in: .whitespacesAndNewlines))
    return Outcome(ok: false, note: String(why.prefix(300)))
  }

  public static func state(uid: uid_t = getuid(), via run: Run = realRun) -> SuperviseAgent.State {
    let r = run(["/bin/launchctl", "print", "gui/\(uid)/\(SuperviseAgent.label)"], nil, 10)
    return SuperviseAgent.state(printStatus: r.timedOut ? 1 : r.status, printOutput: r.out)
  }

  /// `launchctl kickstart -k gui/<uid>/com.talos.supervise`: stops the helper (the bun supervisor, and with it the bridge and an SDK Main)
  /// and starts it again from the code on disk. An unchanged install never does this for a helper that is running (#1449, #1419).
  public static func kickstart(uid: uid_t = getuid(), via run: Run = realRun) -> Outcome {
    let r = run(["/bin/launchctl", "kickstart", "-k", "gui/\(uid)/\(SuperviseAgent.label)"], nil, kickstartLimit)
    if r.ok { return Outcome(ok: true, note: "") }
    let why = r.timedOut ? "timed out" : r.err.trimmingCharacters(in: .whitespacesAndNewlines)
    return Outcome(ok: false, note: String(why.prefix(300)), timedOut: r.timedOut)
  }

  /// The helper's own quit waits up to 5 + 5 + 20 s (apps/bridge/src/supervisor/supervise-order.ts) before launchd kills it, and
  /// `kickstart -k` returns after that: the limit is well above it. A call that still times out is "unknown", not a failure.
  public static let kickstartLimit: Double = 90

  /// When the helper's process started, from `launchctl print`; nil when it is not running or its process cannot be read.
  public static func helperStart(uid: uid_t = getuid(), via run: Run = realRun, started: (Int32) -> Date? = { ProcessInspect.basic($0).map { Date(timeIntervalSince1970: $0.startTime) } }) -> Date? {
    guard case .running(let pid) = state(uid: uid, via: run) else { return nil }
    return started(Int32(pid))
  }
}

/// The launch's helper install, while it runs (#2428): it may be moving the job (bootout, then bootstrap), and a kickstart then can be
/// refused although the helper comes up on the new code. Bounded, so an install that never answers cannot hide a helper that will not restart.
public final class HelperInstallHold: @unchecked Sendable {
  /// The install waits up to 30 s for the old job to go (`GONE_WAIT_MS`, launchd.ts) and only then loads the new one, with a second or two of
  /// retries and the launchctl calls themselves. The hold must outlast all of that: a kickstart in the gap is refused, remembered for the commit,
  /// and the update is undone. `end()` is the real end; this is only the bound for an install that never answers.
  public static let limit: Double = 50
  private let lock = NSLock()
  private var since: Double?
  private var over = false
  private let now: @Sendable () -> Double
  public init(now: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }) { self.now = now }
  public func begin() { lock.withLock { since = now(); over = false } }
  public func end() { lock.withLock { since = nil; over = true } }
  /// The launch's install was asked and has ended (not: never asked).
  public var ended: Bool { lock.withLock { over } }
  public var holds: Bool { lock.withLock { since.map { now() - $0 < Self.limit } ?? false } }
}

/// Restarts the SDK helper onto the code on disk after an update, once per commit (#1449). A failure is remembered too: the next look does
/// not kill the helper again, it answers `.refused` and the updater's health gate puts the previous app back.
public final class SdkHelperRestarter: @unchecked Sendable {
  private let lock = NSLock()
  private var answers: [String: AutoUpdate.MainRestart] = [:]
  private var told = Set<String>()
  private var lastNotYet = false
  /// The last restart answered "not yet" (the install still runs): the updater asks again soon.
  /// Only while the install still holds: an answer left from before (the runtime moved on, nothing asked again) never keeps the retry going.
  public var waiting: Bool { lock.withLock { lastNotYet } && installing() }
  /// Called just before each kickstart: the helper's new start is a new attempt (the app notes the ask so an earlier attempt's give-up stays old).
  public var beforeKick: @Sendable () -> Void = {}
  /// True while this launch's install may be moving the job (`HelperInstallHold`): no kickstart yet, the next look asks again.
  public var installing: @Sendable () -> Bool = { false }
  let run: SuperviseAgentRunner.Run
  let uid: uid_t
  private let started: @Sendable (Int32) -> Date?
  /// How long a restart that timed out is given to show its new process, looked at once a second.
  let newProcessWait: Double
  public init(
    uid: uid_t = getuid(), via run: @escaping SuperviseAgentRunner.Run = SuperviseAgentRunner.realRun, newProcessWait: Double = 10,
    started: @escaping @Sendable (Int32) -> Date? = { ProcessInspect.basic($0).map { Date(timeIntervalSince1970: $0.startTime) } }
  ) {
    self.uid = uid
    self.run = run
    self.newProcessWait = newProcessWait
    self.started = started
  }

  /// CLI mode, launch catch-up (#1458): the helper that runs the thread sessions is kickstarted onto the code on disk, the same way the SDK's
  /// is. A helper that is not running (never installed, or booted out) has nothing to restart: `.notNeeded`.
  public func restartIfRunning(for commit: String) -> AutoUpdate.MainRestart {
    guard case .running = SuperviseAgentRunner.state(uid: uid, via: run) else { return .notNeeded }
    return restart(for: commit)
  }

  /// Whether the helper started after `since`: the proof of that restart. Not installed, or loaded with no process (it runs no old code, and
  /// `restartIfRunning` leaves it alone): nothing to prove. A running one whose start cannot be read, or that started before: not proved.
  public func startedAfter(_ since: Date) -> Bool {
    switch SuperviseAgentRunner.state(uid: uid, via: run) {
    case .notLoaded, .idle: return true
    case .running: return SuperviseAgentRunner.helperStart(uid: uid, via: run, started: started).map { $0 > since } ?? false
    }
  }

  /// The updater's every-look call on the SDK: nothing when the bridge already runs the release; else the one restart for this commit,
  /// and `failed` once (the first look that finds it refused), so the owner hears it once.
  public func restartForUpdate(commit: String, bridgeOnOlderCode: Bool, failed: () -> Void) {
    guard bridgeOnOlderCode else { return lock.withLock { lastNotYet = false } }  // nothing to restart: nothing waits
    guard restart(for: commit) == .refused else { return }
    let first = lock.withLock { told.insert(commit).inserted }
    if first { failed() }
  }

  public func restart(for commit: String, fresh: Bool = false) -> AutoUpdate.MainRestart {
    lock.lock()
    defer { lock.unlock() }
    if !fresh, let a = answers[commit] { return a }
    // not remembered: the next look asks again. The switch's own restart (`fresh`) does not wait: its caller reads any answer but refused as done.
    if !fresh, installing() {
      lastNotYet = true
      return .notYet
    }
    lastNotYet = false
    // a timeout says nothing about whether the restart happened: it counts only when a new process shows, and is tried once more
    let a: AutoUpdate.MainRestart = kickOnce() ?? kickOnce() ?? .refused
    answers[commit] = a
    return a
  }

  /// One kickstart; nil when it timed out and no helper started since it was asked.
  private func kickOnce() -> AutoUpdate.MainRestart? {
    beforeKick()
    let asked = Date()
    let out = SuperviseAgentRunner.kickstart(uid: uid, via: run)
    if !out.timedOut { return out.ok ? .started : .refused }
    let until = ProcessInfo.processInfo.systemUptime + newProcessWait
    while true {
      if let at = SuperviseAgentRunner.helperStart(uid: uid, via: run, started: started), at > asked { return .started }
      if ProcessInfo.processInfo.systemUptime >= until { return nil }
      Thread.sleep(forTimeInterval: 1)
    }
  }
}
