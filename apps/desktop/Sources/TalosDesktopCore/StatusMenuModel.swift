import Foundation

/// Which everyday items the status menu shows, decided apart from SwiftUI so a test can walk them.
public enum StatusMenuModel {
  /// The lines the menu shows under the status lines: the card's reason (a state where the agent is not running), then Talos's own notice.
  public static func noticeLines(card: String?, liveNotice: String) -> [String] {
    var lines: [String] = []
    if let card { lines.append(card) }
    if !liveNotice.isEmpty, liveNotice != card { lines.append(liveNotice) }
    return lines
  }

  /// "Connect a phone…": only once setup is done (before that the setup screen has the phone step).
  public static func connectPhoneTitle(setupDone: Bool) -> String? { setupDone ? MacWords.connectAPhone : nil }
}
