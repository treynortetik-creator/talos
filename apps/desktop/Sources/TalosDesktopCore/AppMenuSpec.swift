import Foundation

/// The menus at the top of the screen, next to the Apple logo. A menu-bar-only app declares none of its own, so the owner
/// found no Settings there (2026-11-01). The names and keys live here, the actions in the app, and a test walks both.
public enum AppMenuSpec {
  public enum Action: String, Equatable, Sendable, CaseIterable {
    case about, settings, macWindow, hide, hideOthers, showAll, quit
    /// Under About: runs the update check now. Once an update is downloaded it reads "Update to x" with a dot (`UpdateMenu`).
    case checkForUpdates
    case showTalos, showTerminal, quickCompose, companionToggle, signIn, signOut, setupChecklist
    case help
    /// View > Reload: the web view of the frontmost Talos window loads its current page again. Never a session, never a terminal pane.
    case reload
    /// Responder-chain window commands (Cmd-W, Cmd-M): SwiftUI's own menu had them, so ours must.
    case closeWindow, minimize
  }

  public struct Item: Equatable, Sendable {
    public var action: Action
    public var title: String
    /// Command-key shortcut, "" for none.
    public var key: String
    public var shift: Bool
    public var option: Bool
    public init(_ action: Action, _ title: String, key: String = "", shift: Bool = false, option: Bool = false) {
      self.action = action
      self.title = title
      self.key = key
      self.shift = shift
      self.option = option
    }
  }

  public struct Menu: Equatable, Sendable {
    public var title: String
    /// nil entries are separators.
    public var items: [Item?]
  }

  /// The Edit menu is built by the app from the standard text commands (Undo, Cut, Copy, Paste, Select All); it sits between
  /// these two so ⌘V works in every text box.
  public static let talosMenu = Menu(
    title: "Talos",
    items: [
      Item(.about, "About Talos"),
      Item(.checkForUpdates, "Check for Updates\u{2026}"), nil,
      Item(.settings, MacWords.settings, key: ","),
      Item(.macWindow, MacWords.macWindowItem), nil,
      Item(.hide, "Hide Talos", key: "h"),
      Item(.hideOthers, "Hide Others", key: "h", option: true),
      Item(.showAll, "Show All"), nil,
      Item(.quit, "Quit Talos", key: "q"),
    ])

  /// Reload is for picking up a new relay or web build without quitting: a quit drops every session the app owns. Cmd-R is free in
  /// the page (its keymap has no KeyR chord) and is one of the app's own menu shortcuts, so `screen_key` accepts "cmd+r".
  public static let viewMenu = Menu(title: "View", items: [Item(.reload, "Reload", key: "r")])

  public static let windowMenu = Menu(
    title: "Window",
    items: [
      Item(.closeWindow, "Close", key: "w"),
      Item(.minimize, "Minimize", key: "m"), nil,
      Item(.showTalos, "Show Talos", key: "t"),
      Item(.showTerminal, MacWords.showAgentScreen),  // no key: ⌘K is search in the Talos window
      Item(.quickCompose, MacWords.quickMessage, key: "n"), nil,
      Item(.companionToggle, "Show Talos character"),
      Item(.signIn, MacWords.connectThisMac),
      Item(.signOut, MacWords.signOutWindow), nil,
      Item(.setupChecklist, "Set up Talos\u{2026}"),
      Item(.macWindow, MacWords.macWindowItem),
    ])

  public static let helpMenu = Menu(title: "Help", items: [Item(.help, "Talos Help", key: "?")])

  public static var all: [Menu] { [talosMenu, viewMenu, windowMenu, helpMenu] }

  /// Every action the spec offers.
  public static var actions: Set<Action> { Set(all.flatMap { $0.items.compactMap { $0?.action } }) }
}

/// Whether Talos is a Dock app right now. macOS shows a top menu only for a regular app, so a window being open makes it one.
public enum ActivationPolicyRule {
  public enum Policy: Equatable, Sendable { case regular, accessory }
  public static func policy(showDockIcon: Bool, hasOpenWindow: Bool) -> Policy {
    (showDockIcon || hasOpenWindow) ? .regular : .accessory
  }
}
