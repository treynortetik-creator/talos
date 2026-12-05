import Foundation
import TalosDesktopCore

/// Runs `talos-app join --json` for the Join a server screen: the app's own process environment (never an agent session's), its own
/// process group, and a time limit that ends the command and anything it started. Blocking: call it off the main thread.
public enum JoinRunner {
  /// The command asks the server twice, 20 s each at most, and makes a key: this outlasts that.
  public static let timeoutSeconds: Double = 90

  /// `command` is how to start `talos-app` (the program and any leading arguments), `env` the login environment the other `talos-app`
  /// calls use. The session markers are taken out here again, so a caller that forgot cannot make the command refuse as an agent.
  public static func join(command: [String], env: [String: String], plan: JoinInvite.Plan, replace: Bool, timeout: Double = timeoutSeconds) -> JoinRun {
    run(command: command, env: env, arguments: plan.arguments(replace: replace), input: plan.input, host: plan.host, secrets: plan.secrets, timeout: timeout)
  }

  /// `talos-app join --discard-unfinished --json`: it stands alone, and is run only after the owner said yes to clearing.
  public static func discard(command: [String], env: [String: String], timeout: Double = timeoutSeconds) -> JoinRun {
    run(command: command, env: env, arguments: JoinInvite.discardArguments, input: nil, host: "this Mac's server", secrets: [], timeout: timeout)
  }

  /// `talos-app join --undo --json`.
  public static func undo(command: [String], env: [String: String], timeout: Double = timeoutSeconds) -> JoinRun {
    run(command: command, env: env, arguments: JoinInvite.undoArguments, input: nil, host: "the earlier server", secrets: [], timeout: timeout)
  }

  /// `input`: standard input (the invite, which the arguments must never hold). The command returns at its first newline.
  static func run(command: [String], env: [String: String], arguments: [String], input: String?, host: String, secrets: [String], timeout: Double) -> JoinRun {
    let r = ProcessRunner.run(command + arguments, env: ClaudeEnvScrub.scrub(env), timeout: timeout, killGroup: true, input: input.map { Data($0.utf8) })
    return JoinRun.make(host: host, status: r.status, timedOut: r.timedOut, stdout: r.out, stderr: r.err, secrets: secrets)
  }
}
