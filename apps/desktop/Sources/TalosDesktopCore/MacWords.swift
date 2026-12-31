import Foundation

/// The words the Mac app shares with the web and iPhone apps (the owner-approved "Plain words" board, 2026-11-20).
/// One word per idea: the agent is "your agent", the relay is "the Talos server", the bridge is "your Mac" (or "Talos on your
/// Mac"). Engineer words (relay, bridge, tmux, session, Terminal, token, MCP, launch command) are allowed in Setup only:
/// `MacWordsGuardTests` fails when one reaches any other Mac screen or the menu bar menu.
public enum MacWords {
  // MARK: the settings tabs

  public static let tabGeneral = "General"
  public static let tabAgent = "Agent"
  public static let tabAccounts = MacSettingsSection.accounts.title
  public static let tabPermissions = MacSettingsSection.permissions.title
  public static let tabSetup = MacSettingsSection.setup.title
  /// The name over the five tabs, in the page's Settings and in the Mac's own window.
  public static let thisMac = "This Mac"

  // MARK: the menu bar menu

  /// Starting has one name, on every button, card and menu.
  public static let startAgent = "Start Talos"
  public static let restartAgent = "Restart your agent"
  public static let startMyAgent = startAgent
  /// The menu under the Talos head speaks for the owner: "my agent".
  public static let restartMyAgent = "Restart my agent"
  public static let openTalos = "Open Talos"
  public static let sendQuickMessage = "Send a quick message\u{2026}"
  public static let signInToClaude = "Sign in to Claude\u{2026}"
  public static let installUpdate = "Install update\u{2026}"
  /// The page inside the Talos window (the Mac window when the page cannot help, `SettingsDoor`).
  public static let settings = "Settings\u{2026}"
  /// The Mac's own window with the settings of this Mac. The page has the same ones, but VoiceOver, Voice Control and a shared screen can
  /// change seven of them only here: the page says so by this name (`needs_click` in apps/web thismac/words.ts).
  public static let macWindow = "Settings in a Separate Window"
  public static let macWindowItem = macWindow + "\u{2026}"
  /// "Another session holds the channels": another Claude is already signed in to the channels this agent needs.
  public static let anotherAgentRunning = "Another agent is already using this account"
  public static let quitKeepsAgent = "Quit Talos"
  public static let quitStopsAgent = "Quit Talos and my agent"
  /// The Your agent card's way to quit and end the agent, where quitting alone would leave it running.
  public static let quitAndStopMyAgent = "Quit Talos and stop my agent"
  /// Shown over the window after one ⌘Q (`QuitHold`), and once it has been held long enough.
  public static let quitHoldHint = "Hold \u{2318}Q or press twice to quit"
  public static let quitTwiceHint = "Press \u{2318}Q twice to quit"
  public static let quitLetGoHint = "Let go to quit"
  /// The Terminal window's second tab: the agents threads run for themselves.
  public static let threadAgentsTab = "Thread agents"
  public static let threadAgentsEmpty = "No thread agents yet. A thread that runs its own agent shows up here once it has started."
  /// The agent's screen button without its dots, how a notice names it.
  public static let agentScreenName = "Show my agent's screen"
  /// Where that button is: every sentence that sends the owner to the agent's own screen says it this way.
  public static let agentScreenPath = path(tabSetup) + " \u{2192} " + agentScreenName
  /// Where to go when nothing is set up: the setup, or the take-over, both named as the menu names them.
  public static let finishSetup = "Choose Set up Talos\u{2026} in the menu bar item, or press \u{201C}" + BlockedText.adoptButton + "\u{201D} in " + path(tabSetup) + "."
  /// The window's title, and the menu item without its dots: one name for one thing.
  public static let quickMessageName = "Quick message"
  public static let quickMessage = "Quick message\u{2026}"
  public static let privacyAndAccess = tabPermissions + "\u{2026}"
  public static let connectThisMac = "Connect this Mac\u{2026}"
  /// Status menu, once setup is done: pairs a phone in its own window (the same pairing as the setup screen's phone step).
  public static let connectAPhone = "Connect a phone\u{2026}"
  /// Signing out of the Talos window on this Mac is not the Claude account (Accounts, "Switch account\u{2026}").
  public static let signOutWindow = "Sign out of the Talos window\u{2026}"
  public static let signOutTitle = "Sign out of this Mac's Talos window?"
  public static let signOutBody =
    "This signs out the Talos window on this Mac only. This Mac stays one of your approved devices; to end that too, choose Disconnect this Mac instead. To use the window again you connect this Mac with a new setup code. It does not change your agent, your phone or your Claude account."
  public static let signOutButton = "Sign out"
  public static let removeTitle = "Remove Talos from this Mac?"
  public static let removeBody =
    "Your agent, its threads and its schedules stop. Nothing of Talos starts anymore when you log in.\n\nYour agent's folder, notes, messages and schedules stay on this Mac."
  /// Added to `removeBody` when the Talos server inside this app runs here.
  public static let removeOwnServer = "The Talos server on this Mac stops too."
  /// Added when that server is at Railway. The plan is paid by the month, also without a project.
  public static let removeRailway = "Your server at Railway keeps running and costing money. If you no longer need it, delete its project at railway.com and cancel your plan there."
  public static let removeButton = "Remove Talos"
  public static let removeRunning = "Removing Talos\u{2026} This can take a minute."
  public static let removedTitle = "Now drag Talos to the Trash"
  public static let removedBody =
    "Talos is off on this Mac. It quits now and shows you the app in Finder.\n\nIf you open Talos again, your agent starts again, but its schedules stay off until you say so. Talos asks you then."
  /// The same once the agent has moved to another Mac: opening Talos again starts nothing.
  public static let removedMovedBody = "Talos is off on this Mac. It quits now and shows you the app in Finder."
  public static let removedShowRest = "Also show my agent's folder, messages and schedules, so I can delete them"
  public static let removedButton = "Quit and show in Finder"
  public static let removeFailedTitle = "Something of Talos is still on"
  public static let removeFailedBody = "Your agent is stopping, but not everything went off. Try again. If that doesn't help, restart your Mac and choose Remove Talos once more."
  public static let removeForeignBody =
    "The background part of Talos on this Mac belongs to another Talos folder, so it stays on. What belongs to this Talos is off."
  public static let removeUpdatingTitle = "Talos is updating right now"
  public static let removeUpdatingBody = "Nothing was removed. Wait until the update is done, then choose Remove Talos again."
  public static let schedulesAgainTitle = "Turn your schedules on again?"
  public static let schedulesAgainBody = "Talos turned them off on this Mac. Paused schedules stay paused."
  public static let schedulesAgainYes = "Yes"
  public static let schedulesAgainNo = "Not now"
  public static let schedulesFailedTitle = "Your schedules are still off"
  public static let schedulesFailedBody = "Open Schedules and press Turn on."
  /// The same without a Talos server: there is no Schedules page.
  public static let schedulesFailedAlone = "Ask your agent in the chat to turn them on."
  /// Disconnect this Mac ends the approval that signing out keeps, so each of the two alerts says that and names the other.
  public static let disconnectTitle = "Disconnect this Mac?"
  public static let disconnectBody =
    "This Mac stops being one of your approved devices, and the Talos window's saved key is deleted. Choose this when you stop using Talos on this Mac. Signing out of the Talos window keeps this Mac approved. Your phone keeps working. Connect this Mac again any time with a new setup code."
  public static let disconnectButton = "Disconnect this Mac"
  /// Asked when the window can't say which device it is. The match is by name, and the list can hold a Mac app on another Mac.
  public static let disconnectAllTitle = "Talos can't tell which device this window is"
  public static let disconnectAllBody =
    "Disconnect every device named \u{201C}Mac app\u{201D} instead? That can include Talos on another Mac. Each one then needs a new setup code. Your phone keeps working."
  public static let disconnectAllButton = "Disconnect them all"
  public static let needsServerAddress = "Needs the Talos server address first."
  public static let shortcutNotSet = "Not set"
  public static let setShortcut = "Set shortcut"
  public static let changeShortcut = "Change shortcut"
  public static let screenRowTitle = "See and use the screen"
  public static func appsItMayUse(_ n: Int) -> String { "Apps it may use (\(n))" }

  /// Accounts, while no Talos server is joined, next to the "Join a server..." button (#2347).
  public static let phoneNeedsServer =
    "Press Use Talos on your phone to use this Mac with Tailscale, choose a paid server, or paste an invite."

  // MARK: Setup only (technical words allowed here)

  public static let showAgentScreen = "Show my agent's screen\u{2026}"
  public static let takeOver = BlockedText.adoptButton + "\u{2026}"

  /// A tab of this Mac's settings, as a sentence names it: true in the page's Settings and in the separate window.
  public static func path(_ tab: String) -> String { "Settings \u{2192} " + thisMac + " \u{2192} " + tab }

  // MARK: the status lines at the top of the menu

  public static func agentLine(_ state: String) -> String { "Agent: " + state }
  public static func serverLine(_ state: String) -> String { "Talos server: " + state }
  public static func macLine(_ state: String) -> String { "Your Mac: " + state }

  // MARK: the guard

  /// Words an owner never reads outside Setup. Whole words, any case ("sessionless" is not "session").
  public static let forbidden = ["relay", "bridge", "tmux", "session", "sessions", "Terminal", "Terminals", "token", "MCP", "launch command", "config.json"]

  public static func forbiddenWords(in text: String) -> [String] {
    forbidden.filter { w in
      text.range(of: "(?<![A-Za-z])" + NSRegularExpression.escapedPattern(for: w) + "(?![A-Za-z])", options: [.regularExpression, .caseInsensitive]) != nil
    }
  }
}
