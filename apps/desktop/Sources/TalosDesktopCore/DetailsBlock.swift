import Foundation

/// "Copy details" on a setup screen that failed: a short block the owner can send to whoever gave them Talos. It carries the app's version,
/// the step's name and the sentence on screen, with the home folder shown as `~` and the Mac user's name removed. Nothing else, and nothing
/// is sent from here.
public enum DetailsBlock {
  /// `text` with this Mac's home folder as `~`, any other `/Users/<name>` as `~`, and the user's name (whole word) as `(user)`.
  public static func redact(_ text: String, home: String, user: String) -> String {
    var t = text
    if !home.isEmpty, home != "/" { t = t.replacingOccurrences(of: home, with: "~") }
    t = t.replacingOccurrences(of: "/Users/[^/\\s]+", with: "~", options: .regularExpression)
    if !user.isEmpty {
      t = t.replacingOccurrences(
        of: "(?<![A-Za-z0-9])" + NSRegularExpression.escapedPattern(for: user) + "(?![A-Za-z0-9])", with: "(user)",
        options: [.regularExpression, .caseInsensitive])
    }
    return t
  }

  public static func block(step: String, reason: String?, version: String, home: String, user: String) -> String {
    var lines = ["Talos \(version)", "Step: \(step)"]
    if let reason, !reason.isEmpty { lines.append(redact(reason, home: home, user: user)) }
    return lines.joined(separator: "\n")
  }
}
