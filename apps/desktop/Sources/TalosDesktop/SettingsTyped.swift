import Foundation
import TalosDesktopCore

/// What a person typed in the settings and has not saved yet. It is kept here and not in the views, so it is still there after another tab,
/// after the page hid this app's part of Settings for a moment, and in both places the settings are drawn. Nothing here saves: Return and a
/// button do (`SettingsView`).
@MainActor
final class SettingsTyped: ObservableObject {
  /// The folder, the server address and the talos-app command.
  @Published var drafts = SettingsDrafts()
  @Published var launchDraft = ""
  @Published var launchLoaded = ""
  @Published var launchError: String?
  @Published var launchSaved = false
  /// A whole start-up command to import.
  @Published var importDraft = ""
  @Published var importError: String?
  /// A bot's token by its connection. Empty again the moment Save is pressed, and once the window is closed or the page is gone (`forgetTokens`).
  @Published var slackTokens: [String: SlackBots.TokenDraft] = [:]
  private var filled = false

  /// The settings are drawn: the boxes show what is saved, and one a person was typing in keeps that.
  func open(_ cfg: DesktopConfig) {
    guard !filled else { return follow(cfg) }
    filled = true
    drafts.load(cfg)
    fillLaunch(cfg)
  }

  /// Something else changed what is saved (an import, a take-over).
  func follow(_ cfg: DesktopConfig) {
    drafts.follow(cfg)
    // Only when the config's line is not already the one on screen: our own save changes the config too, and filling the box again would wipe
    // the "Saved" note it just set.
    if LaunchEdit.shouldReload(draft: launchDraft, loaded: launchLoaded, current: LaunchEdit.line(for: cfg)) { fillLaunch(cfg) }
  }

  func fillLaunch(_ cfg: DesktopConfig) {
    launchLoaded = LaunchEdit.line(for: cfg)
    launchDraft = launchLoaded
    launchError = nil
    launchSaved = false
  }

  func forgetTokens() { if !slackTokens.isEmpty { slackTokens = [:] } }
}
