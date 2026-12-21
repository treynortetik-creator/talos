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

/// Restarts the SDK helper onto the code on disk after an update, once per commit (#1449). A failure is remembered too: the next look does
/// not kill the helper again, it answers `.refused` and the updater's health gate puts the previous app back.
public final class SdkHelperRestarter: @unchecked Sendable {
  private let lock = NSLock()
  private var answers: [String: AutoUpdate.MainRestart] = [:]
  private var told = Set<String>()
  /// Called just before each kickstart: the helper's new start is a new attempt (the app notes the ask so an earlier attempt's give-up stays old).
  public var beforeKick: @Sendable () -> Void = {}
  let run: SuperviseAgentRunner.Run
  let uid: uid_t
  private let started: @Sendable (Int32) -> Date?
  public init(
    uid: uid_t = getuid(), via run: @escaping SuperviseAgentRunner.Run = SuperviseAgentRunner.realRun,
    started: @escaping @Sendable (Int32) -> Date? = { ProcessInspect.basic($0).map { Date(timeIntervalSince1970: $0.startTime) } }
  ) {
    self.uid = uid
    self.run = run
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
    guard bridgeOnOlderCode, restart(for: commit) == .refused else { return }
    let first = lock.withLock { told.insert(commit).inserted }
    if first { failed() }
  }

  public func restart(for commit: String, fresh: Bool = false) -> AutoUpdate.MainRestart {
    lock.lock()
    defer { lock.unlock() }
    if !fresh, let a = answers[commit] { return a }
    // a timeout says nothing about whether the restart happened: the health proof (start times) decides, so it is not a failure here
    beforeKick()
    let out = SuperviseAgentRunner.kickstart(uid: uid, via: run)
    let a: AutoUpdate.MainRestart = out.ok || out.timedOut ? .started : .refused
    answers[commit] = a
    return a
  }
}
