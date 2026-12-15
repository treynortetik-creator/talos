import Foundation

/// The strip above the chat window that works without a server. Without it the plain window looks broken: there are no
/// threads and no sidebar, and nothing says the full app comes from joining a server.
public enum LocalChatBanner {
  public static let message = "This is your agent's chat on this Mac. For threads, your phone and the full app, join a server."
  public static let buttonTitle = "Get the full app"
  /// The one line on the "unavailable" screen, which keeps its own Start Talos button and leaves joining to the strip.
  public static let unavailable = "Local chat is unavailable. Start Talos on this Mac, or use the button above to join a server."

  /// Only while there is no server. With one, the full app opens instead of this window.
  public static func isShown(relayConfigured: Bool) -> Bool { !relayConfigured }

  /// What the button asks for: the Join a server sheet itself, not Settings in general.
  public enum Ask: Equatable { case joinSheet }

  public static func press(open: (Ask) -> Void) { open(.joinSheet) }
}
