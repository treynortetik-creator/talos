import Foundation

/// The crash-loop line (DESKTOP-SPEC 4.3 step 5) and its neighbours. Reads only `agent.name` and `default_thread` from `$TALOS_APP_HOME/config.json`.
public enum CrashPost {
  public struct AppConfig: Equatable, Sendable {
    public var agentName: String?
    public var defaultThread: String?
  }

  public static func readAppConfig(_ data: Data?) -> AppConfig {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
      return AppConfig(agentName: nil, defaultThread: nil)
    }
    let name = (o["agent"] as? [String: Any])?["name"] as? String
    return AppConfig(agentName: name, defaultThread: o["default_thread"] as? String)
  }

  /// Main stopped several times in a row and is not started again by itself. The bridge says the same on a Mac (notices.ts).
  public static let stoppedInARow = "Your agent stopped several times in a row. Open Talos on your Mac to start it again."
  /// Follows it once Main runs again.
  public static let runsAgain = "Your agent is running again."

  /// Why a restart after a crash could not launch at all.
  public enum RestartBlock: String, Sendable {
    case channelsHeld = "channels_held"
    case claudeMissing = "claude_missing"
    case folderMissing = "folder_missing"

    var plain: String {
      switch self {
      case .channelsHeld: return "another agent is using the connection"
      case .claudeMissing: return "Talos couldn’t find Claude"
      case .folderMissing: return "its folder is missing"
      }
    }
  }

  /// The one line for the phone when the Mac gives up on a restart it could never launch. Not the crash-loop wording: the agent
  /// did not keep crashing, it could not be started again.
  public static func restartGaveUp(agentName: String?, why: RestartBlock, at time: String) -> String {
    "\(agentName ?? "The agent") stopped at \(time) and couldn’t restart because \(why.plain). Check Setup in Talos on your Mac."
  }

  /// The one line for the phone when the app opens on a desktop.json it cannot read.
  public static let configUnreadable = "Talos can’t read its settings file. Ask the person who helps you with Talos to check the file."

  /// The one line for the phone when Main ended by itself with exit code 0 more often than the contract allows in an hour
  /// (`clean_exit_loop`) and the Mac stopped starting it again.
  public static func cleanExitLoop(at time: String) -> String {
    "Your agent kept closing, so Talos stopped it at \(time). Open Talos on your Mac to start it again."
  }

  /// `HH:mm` in the Mac's time zone.
  public static func clockTime(_ date: Date, timeZone: TimeZone = .current) -> String {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = timeZone
    f.dateFormat = "HH:mm"
    return f.string(from: date)
  }
}
