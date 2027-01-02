import Foundation

/// The words of Mac settings that more than one place needs (S6).
public enum MacSettingsText {
  public static let title = "Settings"
  // MARK: Settings over the whole Talos window

  public static let back = "Back to Talos"
  public static let closeWindow = "Close"
  public static let restOfSettings = "Open the rest of Settings"
  public static let noServerLine = "This Mac isn't connected to a Talos server."
  public static let signedOutLine = "Sign in to Talos to see the rest of your settings."
  public static let loadingLine = "Talos is still loading."
  public static let unreachableLine = "Talos can't reach its server."
  public static let thisMacLine = "These are the settings of this Mac."
  public static let backLine = "Talos is back."
  public static let companionName = "Talos character"
  public static let companionHint = "A small Talos figure on your screen that shows what your agent is doing."
  /// Where the Talos server address, the talos-app command, importing a start-up command, taking over a running agent, a new conversation and
  /// the logs are. Every notice that points there uses this.
  public static let setupPath = MacWords.path(MacWords.tabSetup)
  public static let agentPath = MacWords.path(MacWords.tabAgent)
  public static let accountsPath = MacWords.path(MacWords.tabAccounts)
  public static let permissionsPath = MacWords.path(MacWords.tabPermissions)
  public static let generalPath = MacWords.path(MacWords.tabGeneral)

  /// Under a setting that does nothing for an agent that runs without a window.
  public static let onlyInAWindow = "Used when your agent runs in a window."
  /// Why "Protect Talos's own settings" cannot be changed; the page says the same (apps/web thismac/words.ts).
  public static let ownCheckNeeded = "The extra lock, or a stricter check set up on this Mac, needs this on."
  /// In a Talos window that is too small for the settings this Mac draws.
  public static let tooSmallHere = "Make the window bigger to see these settings."
  /// Under a box with something typed that is not saved.
  public static let pressReturn = "Press Return to save this."

  /// What Permissions says after a press of the screenshot shortcut without the permission.
  public static let screenshotNeedsScreen =
    "To take a screenshot into a thread, allow \u{201C}\(MacWords.screenRowTitle)\u{201D} below. If macOS offers Quit & Reopen, say yes."

  public static func quitShortcutChoice(_ s: QuitShortcut) -> String {
    switch s {
    case .hold: return "Hold"
    case .twice: return "Press twice"
    case .once: return "At once"
    }
  }
  /// The line under the choice: what ⌘Q does now.
  public static func quitShortcutHelp(_ s: QuitShortcut) -> String {
    switch s {
    case .hold: return "Hold it for about a second and let go, or press it twice quickly. One press only shows a reminder."
    case .twice: return "Press it twice quickly. One press only shows a reminder, however long you hold it."
    case .once: return "One press quits Talos."
    }
  }

  // MARK: the Your agent tab (one line per setting, one caption per section)

  public static let changesApply = "Changes apply the next time your agent starts."
  public static let restartNow = "Restart now"
  /// Under Setup's Details, when the login shell has an API key or another provider for Claude.
  public static let keyLeftOut = "This Mac has a Claude API key or another provider for Claude. Your agent does not use it: it runs on your Claude plan."
  // MARK: wording fixes

  public static let autoConfirmHelp =
    "Claude asks at every start whether it may start with Talos. Talos says yes for you, but only to exactly that question. Anything else waits for you."

  /// M23/M24. The relay box shows nothing for the generic placeholder, so its hint is true.
  public static let relayHint = "auto (from bridge.env)"
  public static let noRelayYet = "Talos can't find your Talos server yet. Add its address in \(setupPath)."
  /// The reason shown at the top of the Connection tab when a door (Show Talos) sent the owner there for want of a relay
  /// address. Only that notice, and only while there is still no address: any other notice belongs to other screens.
  public static func connectionNotice(_ notice: String, hasRelay: Bool) -> String {
    guard !hasRelay, notice == noRelayYet else { return "" }
    return notice
  }
  public static func relayDraft(_ configured: String) -> String {
    let c = configured.trimmingCharacters(in: .whitespacesAndNewlines)
    return c.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == RelayConfig.placeholder || c == "auto" ? "" : configured
  }
  public static func relayUsing(_ url: String?) -> String {
    url.map { "Using \($0)" } ?? "No address yet. Type one here."
  }

  /// M27. Start at login: what the line under the switch says for each state the system can report.
  public static let loginPending = "Waiting for you to approve Talos in System Settings \u{2192} General \u{2192} Login Items. It will not start at login until you do."
}

/// Build number and the files the General tab links to.
public enum MacAbout {
  public static func versionLine(version: String, build: String?) -> String {
    guard let b = build, !b.isEmpty, b != version else { return "Version \(version)" }
    return "Version \(version) (build \(b))"
  }

  public enum Reveal: Equatable, Sendable {
    case show(String)
    case missing(String)
  }

  public static func reveal(path: String, exists: Bool, what: String, madeBy: String) -> Reveal {
    exists ? .show(path) : .missing("No \(what) yet. \(madeBy)")
  }

  public static let logMissing = "The Mac app writes it the first time it records an event."
  public static let configMissing = "It is created when you set up the agent folder in the Setup checklist (Create, Adopt or Choose), Import your launch command, or Adopt a running session."
}

/// What Import and Adopt say (U6, U7).
public enum SetupText {
  public static let importSaved =
    "Saved. Your launch command is now your setup. Starting the session; if Claude asks you to confirm anything, answer it in \(MacWords.agentScreenPath)."
  /// Import that did not start the session (it was refused, see the menu bar item).
  public static let importSavedNotStarted =
    "Saved. Your launch command is now your setup. Nothing has started yet: choose \(MacWords.startMyAgent) in the menu bar item when you are ready."
  /// Import while a session is up: the running agent keeps the command it started with.
  public static let importSavedRunning =
    "Saved. The session that is running keeps its old command; the new one applies the next time it starts (\(MacWords.restartMyAgent) in the menu bar item)."
  public static func importNotSaved(path: String) -> String {
    "Couldn't save the setup file (\(path)). Check that the folder exists and that you can write to it."
  }
  public static let launchNeedsSetup =
    "Nothing is set up yet. \(MacWords.finishSetup)"
}
