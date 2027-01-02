import Foundation

// The words of one Settings' rows, the same on the page and on the Mac: this app's copy of packages/protocol/src/mac-settings-rows.ts, held
// against it by NativeFixtureTests. Change a sentence there and here.

extension MacSettingKey {
  /// The row's name, on the page and in the settings this app draws.
  public var title: String { words.title }
  /// One short line under the title, or empty.
  public var line: String { words.line }

  private var words: (title: String, line: String) {
    switch self {
    case .openAtLogin: return ("Open Talos when I log in", "")
    case .openWindowAtLaunch: return ("Open the Talos window when Talos starts", "")
    case .showInDock: return ("Show Talos in the Dock", "")
    case .quitShortcut: return ("Quit with \u{2318}Q", "")
    case .keepAwakeOnAC: return ("Keep my Mac awake", "")
    case .autoUpdate: return ("Automatic updates", "Installs new versions. A busy agent gets three minutes, then it is interrupted.")
    case .characterShow: return ("Show the Talos character", "")
    case .characterWander: return ("Let it wander", "")
    case .characterSize: return ("Size", "")
    case .characterReplies: return ("It brings me new replies", "")
    case .characterSeasonal: return ("Seasonal looks", "")
    case .startSessionOnLaunch: return ("Start my agent when Talos opens", "Off still reconnects to your agent if it is already running.")
    case .autoRestart: return ("Restart it if it stops by itself", "")
    case .keepWorking: return ("Keep it working when I quit Talos", "")
    case .notifyThread: return ("Tell me about problems in", "The thread that hears when your agent keeps crashing.")
    case .replyBanners: return ("Also show reply banners with the Talos character", "Off: the character's bubble replaces the banner when it can show the reply.")
    case .openTerminalOnDialog: return ("Show my agent's screen when it needs me", "")
    case .unstickMain: return ("Unstick my agent when it stops answering", "Presses Esc once and sends your message again when your agent hangs on it.")
    case .sdkDefault: return ("Run my agent and threads without a window", "They run inside Talos. A busy one moves when it is done.")
    case .ownCheck: return ("Protect Talos's own settings", "Your agent is kept from changing Talos's switches and schedules by itself. You can still ask it to. A change here restarts your agent if it is running.")
    }
  }
}

extension MacSettingsNativeRow {
  /// The row's name: what the page's search finds it by, and what the row says.
  public var title: String { words.title }
  /// One short line under the title, or empty.
  public var line: String { words.line }

  private var words: (title: String, line: String) {
    switch self {
    case .claudeAccount: return ("Claude account", "Your agent uses the Claude account you signed in with.")
    case .connectThisMac: return ("Connect this Mac", "So your phone can reach your agent through it.")
    case .signOutWindow: return ("Sign out of the Talos window", "")
    case .disconnectThisMac: return ("Disconnect this Mac", "")
    case .agentCopy: return ("A copy of my agent", "")
    case .permissionMode: return ("How much my agent asks before it acts", "")
    case .notifications: return ("Notifications", "")
    case .filesAndFolders: return ("Files and folders", "")
    case .protectedFiles: return ("Messages and protected files", "Lets your agent read your Messages and other protected files.")
    case .screen: return ("See and use the screen", "")
    case .screenAnyApp: return ("Let my agent use any app", "")
    case .allowedApps: return ("Apps my agent may use", "")
    case .screenTest: return ("Test screen control", "")
    case .otherApps: return ("Work in other apps", "Lets your agent work in Mail, Calendar, Finder and other apps.")
    case .microphone: return ("Microphone", "Only for when your agent records something.")
    case .camera: return ("Camera", "Anything your agent captures.")
    case .contacts: return ("Contacts", "Looking people up.")
    case .photos: return ("Photos", "Reading your photo library.")
    case .musicLibrary: return ("Music library", "Reading your music library.")
    case .networkFolders: return ("Network folders", "Files on network shares.")
    case .cloudFolders: return ("Cloud folders", "iCloud Drive and other cloud folders.")
    case .otherAppsData: return ("Other apps' data", "Other apps' data folders.")
    case .checkPermissions: return ("Check again", "Look again at what your Mac allows.")
    case .startCommand: return ("Command that starts my agent", "")
    case .importCommand: return ("Import my start command", "")
    case .takeOver: return ("Take over a running agent", "")
    case .agentFolder: return ("My agent's folder", "")
    case .agentHost: return ("Where my agent runs", "")
    case .autoConfirmRestart: return ("Answer Claude's start-up question for me", "")
    case .serverAddress: return ("Talos server address", "")
    case .joinServer: return ("Join a server", "")
    case .talosAppCommand: return ("talos-app command", "")
    case .connectByCommand: return ("Connect by command", "")
    case .slackKey: return ("Slack key", "")
    case .quickMessageShortcut: return ("Quick message shortcut", "Write to your agent from any app.")
    case .screenshotShortcut: return ("Screenshot shortcut", "Pick part of your screen. It lands in your last thread.")
    case .agentScreen: return ("Show my agent's screen", "")
    case .problemReport: return ("Problem report", "")
    case .settingsFile: return ("Settings file", "")
    case .appLog: return ("Mac app's log", "")
    case .copyTerminalCommand: return ("Copy the terminal command", "")
    case .copyJoinCommand: return ("Copy the command to join my agent", "")
    case .version: return ("Version", "")
    case .removeTalos: return ("Remove Talos from this Mac", "Stops your agent and all that starts by itself. Your agent's things stay.")
    }
  }
}

extension MacSettingsSection {
  /// The tab's name, which the part shows itself at its top. "My agent now" has no name of its own: its state line stands there.
  public var title: String {
    switch self {
    case .agentNow: return "Agent"
    case .accounts: return "Accounts"
    case .permissions: return "Permissions"
    case .setup: return "Setup"
    }
  }
}
