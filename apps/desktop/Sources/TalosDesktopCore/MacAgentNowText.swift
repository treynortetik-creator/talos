import Foundation

/// "My agent now": what it offers and what it says, at the top of the Agent tab.
public enum MacAgentNowText {
  public static let start = "Start"
  public static let stop = "Stop"
  public static let restart = "Restart"
  public static let stopMyAgent = "Stop my agent"
  /// The window with every notice and every thread session.
  public static let moreTitle = "My agent"
  /// The question before a stop. Without a window the stop is kept on file; in a window it lasts until Talos next opens.
  public static func stopQuestion(onSdk: Bool) -> String {
    onSdk
      ? "Stop my agent? It stays off, also after a restart, until you start it again."
      : "Stop my agent? It starts again when Talos next opens, unless \u{201C}\(MacSettingKey.startSessionOnLaunch.title)\u{201D} is off."
  }
  public static let stopFailed = "Talos could not stop your agent. Try again in a minute."
  /// It runs in one place and is set to another: no restart until it is there.
  public static let restartWaits = "Your agent moves as soon as it has finished. You can restart it after that."
  public static func more(_ n: Int) -> String { "and \(n) more" }
  public static func threadSessions(_ n: Int) -> String { n == 1 ? "1 thread session" : "\(n) thread sessions" }

  public enum Button: Equatable, Sendable { case start, stop }
  /// Start or Stop, never both; nil while neither would do anything. `up`: it runs. `mayStop`: this app can stop it.
  public static func button(startOffered: Bool, up: Bool, mayStop: Bool, stopping: Bool) -> Button? {
    if stopping { return nil }
    if startOffered { return .start }
    return up && mayStop ? .stop : nil
  }
}
