import Foundation
import TalosDesktopCore

/// Runs `talos-app slack bot-token <connection>` (#1812) on a pty and gives it the token at its prompt. The CLI is terminal-only, so
/// a pipe will not do. The token goes through the pty write and nowhere else: not argv, not the environment, not a file, not a log.
/// The bridge (through the CLI) checks it and writes the Keychain; this app never does. Which talos-app runs is `OwnerCli`'s call.
public enum SlackBotTokenRun {
  public struct Result: Equatable, Sendable {
    /// Exit status 0 of the CLI: the bridge says it saved (or removed) it.
    public var ok: Bool
    /// One line for the owner, the CLI's own when it printed one.
    public var line: String
    public init(ok: Bool, line: String) {
      self.ok = ok
      self.line = line
    }
  }

  /// Save through the CLI `OwnerCli` found. A refusal sends nothing. `token` is zeroed before this returns, whatever happened.
  public static func save(
    cli: OwnerCli.Result, connection: String, token: inout [UInt8], promptTimeout: Double = 20, timeout: Double = 90
  ) -> Result {
    defer { for i in token.indices { token[i] = 0 } }
    switch cli {
    case .refused(let words): return Result(ok: false, line: words)
    case .found(let f): return save(command: f.command, env: f.env, connection: connection, token: &token, promptTimeout: promptTimeout, timeout: timeout)
    }
  }

  static func save(
    command: [String], env: [String: String], connection: String, token: inout [UInt8], promptTimeout: Double, timeout: Double
  ) -> Result {
    defer { for i in token.indices { token[i] = 0 } }
    guard !token.isEmpty else { return Result(ok: false, line: SlackBots.nothingToSave) }
    var send = token + [UInt8(ascii: "\n")]
    defer { for i in send.indices { send[i] = 0 } }
    let r = PtyRunner.runPrompted(
      command + SlackBots.args(connection: connection, remove: false), env: SlackBots.childEnv(env), timeout: timeout,
      prompted: PtyRunner.Prompted(prompt: SlackBots.prompt, send: send, promptTimeout: promptTimeout))
    let secret = String(decoding: token, as: UTF8.self)
    switch r.outcome {
    case .couldNotRun: return Result(ok: false, line: SlackBots.couldNotRun)
    case .timedOut(let text):
      return Result(ok: false, line: r.wrote ? lineOr(text, secret, SlackBots.timedOut) : SlackBots.noPrompt)
    case .finished(let status, let text):
      // it ended without asking: nothing was sent, and what it said (it holds no token) is the best reason there is
      guard r.wrote else { return Result(ok: false, line: lineOr(text, nil, SlackBots.noPrompt)) }
      return Result(ok: status == 0, line: lineOr(text, secret, status == 0 ? "Saved." : "The token was not saved."))
    }
  }

  public static func remove(cli: OwnerCli.Result, connection: String, timeout: Double = 60) -> Result {
    guard case .found(let f) = cli else {
      if case .refused(let words) = cli { return Result(ok: false, line: words) }
      return Result(ok: false, line: OwnerCli.notFound)
    }
    let o = PtyRunner.run(f.command + SlackBots.args(connection: connection, remove: true), env: SlackBots.childEnv(f.env), timeout: timeout)
    switch o {
    case .couldNotRun: return Result(ok: false, line: "Couldn't run talos-app, so nothing was removed.")
    case .timedOut(let text): return Result(ok: false, line: lineOr(text, nil, "talos-app did not finish in time."))
    case .finished(let status, let text):
      return Result(ok: status == 0, line: lineOr(text, nil, status == 0 ? "Removed." : "The token was not removed."))
    }
  }

  private static func lineOr(_ text: String, _ secret: String?, _ fallback: String) -> String {
    let l = SlackBots.outputLine(text, secret: secret)
    return l.isEmpty ? fallback : l
  }
}
