import Foundation

/// Talos Help is one page inside the Talos app (the web app's `/help`), written once. The Mac's Help menu item, the menu bar
/// item and the setup checklist all open that page in the Talos window; there is no second copy of the text on the Mac.
public enum HelpPage {
  /// The in-app path. It must stay a path the window accepts (`AppPath`), and the web app must have a page there.
  public static let path = "/help"

  public enum Plan: Equatable, Sendable {
    /// Show the Talos window and send it to the page.
    case showPage(path: String)
    /// There is no Talos server, so there is no page to show: the agent in the chat is the help.
    case askAgent
  }

  public static func plan(hasRelay: Bool) -> Plan {
    hasRelay ? .showPage(path: path) : .askAgent
  }

  public static let askTitle = "Ask your agent"
  public static let askBody = "Your agent knows how Talos works. Write your question in the chat."
  public static let askButton = "Open the chat"
}
