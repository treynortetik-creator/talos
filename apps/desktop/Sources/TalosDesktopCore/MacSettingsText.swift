import Foundation

/// The words of Mac settings that more than one place needs, and the "when does this apply" line for every Mac setting
/// (S6). The names follow the owner's call of 2026-11-01 (O6): "Mac settings" is this window, "Settings" is the page inside
/// the Talos window, "Companion" is the character.
public enum MacSettingsText {
  public static let windowTitle = "Settings"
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
  /// In a Talos window that is too small for the settings this Mac draws.
  public static let tooSmallHere = "There is too little room for these settings here."
  public static let openSeparately = "Open in a separate window"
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

  public enum Setting: String, CaseIterable, Sendable {
    case agentFolder, launchCommand, permissionMode, host, notifyThread
    case autoRestart, autoConfirmRestart, startSessionOnLaunch, openTerminalOnDialog
    case relayAddress, talosAppCommand
    case composeHotkey, captureHotkey
    case startAtLogin, dockIcon, quitShortcut, keepAwake, companion, openWindowAtLaunch, autoUpdate, unstickMain, sdkDefault
  }

  /// When a change takes effect. Never empty: a setting that applies at once says "Applies now."
  public static func applies(_ s: Setting) -> String {
    switch s {
    case .agentFolder: return AgentFolderCheck.appliesNote
    case .launchCommand: return "Applies the next time the agent starts, and that start is a cold start. Nothing restarts on its own."
    case .permissionMode: return PermissionModeSetting.applies
    case .host: return HostChoice.appliesNote
    case .notifyThread: return "Applies to the next crash post."
    case .autoRestart: return "Applies from the next crash."
    case .autoConfirmRestart: return "Applies from the next start."
    case .startSessionOnLaunch: return "Applies the next time Talos opens."
    case .openTerminalOnDialog: return "Applies from the next time the agent needs you."
    case .relayAddress: return "Applies when you press Return. The Talos window reloads then."
    case .talosAppCommand: return "Applies to the next Sign in or Forget this Mac."
    case .composeHotkey, .captureHotkey: return "Applies now."
    case .startAtLogin: return "Applies the next time you log in."
    case .dockIcon: return "Applies now."
    case .quitShortcut: return "Applies now."
    case .keepAwake: return "Applies now."
    case .companion: return "Applies now."
    case .openWindowAtLaunch: return "Applies the next time Talos starts."
    case .unstickMain: return "Applies now."
    case .sdkDefault: return "Applies now. Your agent and a thread that is quiet move within a few seconds; one that is replying moves when it is done."
    case .autoUpdate: return "Applies now. Off stops a check or a waiting update; an update already being put in place finishes."
    }
  }

  // MARK: the Your agent tab (one line per setting, one caption per section)

  public static let changesApply = "Changes apply the next time your agent starts."
  public static let restartNow = "Restart now"
  /// Under Setup's Details, when the login shell has an API key or another provider for Claude.
  public static let keyLeftOut = "This Mac has a Claude API key or another provider for Claude. Your agent does not use it: it runs on your Claude plan."
  // MARK: wording fixes (M22 to M30)

  /// M22. The old label read as if Talos asked you to confirm; on means Talos presses Enter for you.
  public static let autoConfirmHelp =
    "Claude asks at every start whether it may start with Talos. Talos says yes for you, but only to exactly that question. Anything else waits for you."

  /// M23/M24. The relay box shows nothing for the generic placeholder, so its hint is true.
  public static let relayHint = "auto (from bridge.env)"
  public static let noRelayYet = "Talos can't find your Talos server yet. Add its address in \(setupPath)."
  /// The reason shown at the top of the Connection tab when a door (Help, Show Talos) sent the owner there for want of a relay
  /// address. Only those two notices, and only while there is still no address: any other notice belongs to other screens.
  public static func connectionNotice(_ notice: String, hasRelay: Bool) -> String {
    guard !hasRelay, notice == HelpPage.noRelay || notice == noRelayYet else { return "" }
    return notice
  }
  public static func relayDraft(_ configured: String) -> String {
    let c = configured.trimmingCharacters(in: .whitespacesAndNewlines)
    return c.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == RelayConfig.placeholder || c == "auto" ? "" : configured
  }
  public static func relayUsing(_ url: String?) -> String {
    url.map { "Using \($0)" } ?? "No address yet. Type one here, or run talos-app init --relay-url."
  }

  /// M29. The menu entry that ends a snooze says so.
  public static func snoozeEntry(until time: String) -> String { "End snooze (snoozed until \(time))" }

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
