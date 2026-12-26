import Foundation

/// Where the agent really is, for "My agent now", the menu's Restart and "Quit and stop". The setting only says where it should be: a busy agent
/// moves once it has finished, and one whose move is refused stays where it is, so what runs comes first and the setting counts when nothing does.
public struct AgentPlace: Equatable, Sendable {
  /// An agent in a window is up: starting, working, restarting or stopping.
  public var windowUp: Bool
  /// An agent without a window is up: its host's file names a live process.
  public var sdkUp: Bool
  /// The settings say "without a window".
  public var setToSdk: Bool

  public init(windowUp: Bool, sdkUp: Bool, setToSdk: Bool) { (self.windowUp, self.sdkUp, self.setToSdk) = (windowUp, sdkUp, setToSdk) }

  public var onSdk: Bool { !windowUp && (sdkUp || setToSdk) }
  public var isUp: Bool { windowUp || sdkUp }
  /// It runs on the side the settings no longer name.
  public var moveWaits: Bool { isUp && onSdk != setToSdk }
  /// Who has to hear a Stop: the side that runs, and during a move also the one it goes to, or that side would start it.
  public var stopsWindow: Bool { !onSdk || !setToSdk }
  public var stopsHelper: Bool { sdkUp || setToSdk }
}
