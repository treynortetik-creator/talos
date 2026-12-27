import Foundation

/// Why a thread did not start (`start_failed`), in words for the person: the same sentences as the bridge's
/// (apps/bridge/src/router/start-why.ts): change both. `detail` is the refusal as it was recorded; nothing of it is repeated here but a
/// setting's plain name. Only Restart starts a failed thread again.
public enum StartWhy {
  public static func sentence(_ detail: String?) -> String {
    let d = detail ?? ""
    if let names = settingNames(d) {
      switch names.count {
      case 0: return "A setting in your agent's folder isn't allowed in threads. Ask your agent to remove it from its settings, then press Restart."
      case 1: return "A setting in your agent's folder isn't allowed in threads: \(names[0]). Ask your agent to remove it from its settings, then press Restart."
      default:
        return "Settings in your agent's folder aren't allowed in threads: \(names.joined(separator: ", ")). Ask your agent to remove them from its settings, then press Restart."
      }
    }
    if has(d, #"settings(\.local)?\.json (cannot be read|is not |has an env that)"#) {
      return "The settings in your agent's folder can't be read. Ask your agent to repair them, then press Restart."
    }
    if has(d, #"(?s)^the (thread )?folder .* (does not exist$|cannot be resolved)"#) {
      return "Its folder isn't there. Put it back (or connect its drive), then press Restart."
    }
    if d.hasPrefix("no claude program") { return "Talos can't find Claude Code on your Mac. Install it, then press Restart." }
    if d == "nobody is signed in" {
      return "You're not signed in to the agent that answers here. Sign in in Settings, Other agents, then press Restart."
    }
    if has(d, "did not finish starting in time|no verified hello|never connected to Talos") {
      return "It took too long to start. Press Restart to try again."
    }
    if has(d, "ended while it was starting|exited (while starting|during its start)") {
      return "It stopped while it was starting. Press Restart to try again."
    }
    return "Press Restart to try again. If it happens again, show your agent the details."
  }

  private static func has(_ text: String, _ pattern: String) -> Bool { text.range(of: pattern, options: .regularExpression) != nil }

  /// The setting names a refusal lists, when each is a plain name; nil when it is not about a setting.
  private static func settingNames(_ d: String) -> [String]? {
    guard let r = d.range(of: #"(?<= sets ).{1,140}?(?= (in env, which|for the session, which))"#, options: .regularExpression) else { return nil }
    return d[r].components(separatedBy: ", ").filter { has($0, #"^[A-Za-z0-9_]{1,64}$"#) }
  }
}
