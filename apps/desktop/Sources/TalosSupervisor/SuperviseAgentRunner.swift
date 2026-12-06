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
}
