import Foundation

// Swift mirror of the one-Settings messages (`packages/protocol/src/native.ts`) and of the row ids in
// `packages/protocol/src/mac-settings-rows.ts`. `Tests/.../NativeFixtureTests` compares both with the shared examples, so a row
// cannot be added on one side alone.
// `MacSettingsDesk` answers them; it is silent in a page that was not offered them (`WebPolicy.macSettings`).

/// The page rows: the only keys `mac_settings_set` can carry.
public enum MacSettingKey: String, CaseIterable, Sendable {
  case openAtLogin = "open_at_login"
  case openWindowAtLaunch = "open_window_at_launch"
  case showInDock = "show_in_dock"
  case quitShortcut = "quit_shortcut"
  case keepAwakeOnAC = "keep_awake_on_ac"
  case autoUpdate = "auto_update"
  case characterShow = "character_show"
  case characterWander = "character_wander"
  case characterSize = "character_size"
  case characterReplies = "character_replies"
  case characterSeasonal = "character_seasonal"
  case startSessionOnLaunch = "start_session_on_launch"
  case autoRestart = "auto_restart"
  case keepWorking = "keep_working"
  case notifyThread = "notify_thread"
  case replyBanners = "reply_banners"
  case openTerminalOnDialog = "open_terminal_on_dialog"
  case unstickMain = "unstick_main"
  case sdkDefault = "sdk_default"
  case ownCheck = "own_check"
}

extension MacSettingKey {
  /// A set of this key is taken only after a person's own press on its row in that window (`SettingsPress`), one set per press. Not the
  /// click `run_witness` spends. No `default`: a new key has to be decided here.
  public var needsPress: Bool {
    switch self {
    case .openAtLogin, .autoUpdate, .startSessionOnLaunch, .autoRestart, .keepWorking, .unstickMain, .sdkDefault, .ownCheck:
      return true
    case .openWindowAtLaunch, .showInDock, .quitShortcut, .keepAwakeOnAC, .characterShow, .characterWander, .characterSize,
      .characterReplies, .characterSeasonal, .notifyThread, .replyBanners, .openTerminalOnDialog:
      return false
    }
  }
}

/// The rows the app draws itself. The page knows their words and never their values. The app always draws every one of them:
/// one that does not apply on this Mac (`slackKey`, `copyJoinCommand`, `connectThisMac`) says in a line why. Which rows are
/// available is never sent to the page.
public enum MacSettingsNativeRow: String, CaseIterable, Sendable {
  case claudeAccount = "claude_account"
  case connectThisMac = "connect_this_mac"
  case signOutWindow = "sign_out_window"
  case disconnectThisMac = "disconnect_this_mac"
  case agentCopy = "agent_copy"
  case permissionMode = "permission_mode"
  case notifications
  case filesAndFolders = "files_and_folders"
  case protectedFiles = "protected_files"
  case screen
  case screenAnyApp = "screen_any_app"
  case allowedApps = "allowed_apps"
  case screenTest = "screen_test"
  case otherApps = "other_apps"
  case microphone
  case camera
  case contacts
  case photos
  case musicLibrary = "music_library"
  case networkFolders = "network_folders"
  case cloudFolders = "cloud_folders"
  case otherAppsData = "other_apps_data"
  case checkPermissions = "check_permissions"
  case startCommand = "start_command"
  case importCommand = "import_command"
  case takeOver = "take_over"
  case agentFolder = "agent_folder"
  case agentHost = "agent_host"
  case autoConfirmRestart = "auto_confirm_restart"
  case serverAddress = "server_address"
  case joinServer = "join_server"
  case talosAppCommand = "talos_app_command"
  case connectByCommand = "connect_by_command"
  case slackKey = "slack_key"
  case quickMessageShortcut = "quick_message_shortcut"
  case screenshotShortcut = "screenshot_shortcut"
  case agentScreen = "agent_screen"
  case problemReport = "problem_report"
  case settingsFile = "settings_file"
  case appLog = "app_log"
  case copyTerminalCommand = "copy_terminal_command"
  case copyJoinCommand = "copy_join_command"
  case version
  case removeTalos = "remove_talos"
}

/// What `mac_settings_open` may name. `agentNow` is no tab and has no rows: "My agent now" at the top of the Agent tab.
public enum MacSettingsSection: String, CaseIterable, Sendable {
  case agentNow = "agent_now"
  case accounts, permissions, setup
}

extension MacSettingsNativeRow {
  /// The shape of a row id (`^[a-z][a-z0-9_]{0,63}$`), known here or not.
  static func isRowId(_ s: String) -> Bool {
    let u = s.unicodeScalars
    guard let f = u.first, (1...64).contains(u.count), ("a"..."z").contains(f) else { return false }
    return u.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "_" }
  }

  /// The tab the row is on: `mac_settings_open.row` must be one of its `section`.
  public var section: MacSettingsSection {
    switch self {
    case .claudeAccount, .connectThisMac, .signOutWindow, .disconnectThisMac, .agentCopy: return .accounts
    case .permissionMode, .notifications, .filesAndFolders, .protectedFiles, .screen, .screenAnyApp, .allowedApps, .screenTest,
      .otherApps, .microphone, .camera, .contacts, .photos, .musicLibrary, .networkFolders, .cloudFolders, .otherAppsData,
      .checkPermissions:
      return .permissions
    case .startCommand, .importCommand, .takeOver, .agentFolder, .agentHost, .autoConfirmRestart, .serverAddress, .joinServer,
      .talosAppCommand, .connectByCommand, .slackKey, .quickMessageShortcut, .screenshotShortcut, .agentScreen, .problemReport,
      .settingsFile, .appLog, .copyTerminalCommand, .copyJoinCommand, .version, .removeTalos:
      return .setup
    }
  }
}

/// One page row's value, of the kind its key takes.
public enum MacSettingValue: Equatable, Sendable {
  case on(Bool)
  case whileWorking
  /// `character_size`: "standard" or "mini".
  case size(String)
  /// `quit_shortcut`: what ⌘Q asks for.
  case quit(QuitShortcut)
  /// `notify_thread`: a thread id, or nil for the default thread.
  case thread(String?)

  public static let sizes = ["standard", "mini"]

  /// nil = not the kind `key` takes.
  static func decode(_ raw: Any?, for key: MacSettingKey) -> MacSettingValue? {
    switch key {
    case .keepAwakeOnAC where raw as? String == "working": return .whileWorking
    case .characterSize:
      guard let s = raw as? String, sizes.contains(s) else { return nil }
      return .size(s)
    case .quitShortcut:
      return (raw as? String).flatMap(QuitShortcut.init(rawValue:)).map(MacSettingValue.quit)
    case .notifyThread:
      if raw is NSNull { return .thread(nil) }
      guard let s = raw as? String, ThreadIdRule.isValid(s) else { return nil }
      return .thread(s)
    default:
      return JSONValue.bool(raw).map(MacSettingValue.on)
    }
  }

  func fits(_ key: MacSettingKey) -> Bool { MacSettingValue.decode(object, for: key) == self }

  var object: Any {
    switch self {
    case .on(let b): return b
    case .whileWorking: return "working"
    case .size(let s): return s
    case .quit(let q): return q.rawValue
    case .thread(let t): return t.map { $0 as Any } ?? NSNull()
    }
  }
}

/// How the page is drawn (`mac_settings_open`), so the native part looks alike. `name` is a built-in theme, painted with this
/// app's own copy of that palette: the page sends no custom theme's name and no colour (for a custom theme it sends the nearest
/// built-in, with the right mode).
public struct MacSettingsLook: Equatable, Sendable {
  public enum Mode: String, Sendable { case light, dark }
  public enum TextSize: String, CaseIterable, Sendable { case standard = "default", large, larger, largest }
  /// `STOCK_THEME_IDS` (packages/protocol/src/theme.ts).
  public enum ThemeName: String, CaseIterable, Sendable {
    case talos
    case villa
    case paper
    case ink
    case hearth
    case olive
    case iris
    case rose
    case harbor
    case clear
    // the darkest goes last
    case night
  }
  public var mode: Mode
  public var name: ThemeName
  public var textSize: TextSize

  public init(mode: Mode, name: ThemeName, textSize: TextSize) {
    self.mode = mode
    self.name = name
    self.textSize = textSize
  }

  /// nil = malformed. A well-formed name this app does not know (a newer page) is drawn as `talos`.
  static func theme(_ s: String) -> ThemeName? {
    isThemeName(s) ? ThemeName(rawValue: s) ?? .talos : nil
  }

  private static func isThemeName(_ s: String) -> Bool {
    let u = s.unicodeScalars
    guard let f = u.first, (1...32).contains(u.count), ("a"..."z").contains(f) else { return false }
    return u.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }
  }
}

/// Why a `mac_settings_set` did not happen (`MAC_SETTING_REASONS`).
public enum MacSettingReason: String, CaseIterable, Sendable {
  case needsClick = "needs_click"
  case lockedWhileRunning = "locked_while_running"
  case lockedWhileThreadsRun = "locked_while_threads_run"
  case lockedWhileAgentAndThreadsRun = "locked_while_agent_and_threads_run"
  case alwaysOn = "always_on"
  case unknownThread = "unknown_thread"
  case couldNotSave = "could_not_save"
  case notAvailable = "not_available"
}

/// Why a row cannot be changed right now (`MAC_SETTING_LOCKS`). For `keepWorking` the three "running" codes say what to stop, as
/// `KeepWorking.lockNote` does: the agent, the thread agents, or both; `alwaysOn`: the agent runs without a window and outlives Talos anyway.
public enum MacSettingLock: String, CaseIterable, Sendable {
  case lockedWhileRunning = "locked_while_running"
  case lockedWhileThreadsRun = "locked_while_threads_run"
  case lockedWhileAgentAndThreadsRun = "locked_while_agent_and_threads_run"
  case alwaysOn = "always_on"
  case notAvailable = "not_available"
}

/// What the page says under a row (`MAC_SETTING_NOTES`): the app sends the code, the page owns the words.
public enum MacSettingNote: String, CaseIterable, Sendable {
  case loginNeedsApproval = "login_needs_approval"
  case onBattery = "on_battery"
  case awakeRefused = "awake_refused"
  /// The character is switched on but snoozed away. A `mac_settings_set` of `character_show` to true ends the snooze (also when
  /// the value already reads true): that is how "End snooze" survives.
  case characterSnoozed = "character_snoozed"
  /// No character art could be loaded or drawn at all (a few rejected clips do not count). It wins over `characterSnoozed`.
  /// The code only: the app's own text for it holds a file path and is never sent.
  case characterArtProblem = "character_art_problem"
  /// Reply bubbles are held back: a mic has been in use for so long it looks stuck (`micStuck`, nothing else).
  case characterRepliesHeld = "character_replies_held"
  /// Talos can't tell whether you're in a meeting, so replies are NOT held back.
  case characterMicUnknown = "character_mic_unknown"
  /// Saved; applies when Talos is next opened, and the agent can't start until then.
  case afterReopen = "after_reopen"
}

extension MacSettingNote {
  /// The keys this code goes with.
  public var keys: [MacSettingKey] {
    switch self {
    case .loginNeedsApproval: return [.openAtLogin]
    case .onBattery, .awakeRefused: return [.keepAwakeOnAC]
    case .characterSnoozed, .characterArtProblem: return [.characterShow]
    case .characterRepliesHeld, .characterMicUnknown: return [.characterReplies]
    case .afterReopen: return [.keepWorking]
    }
  }
}

/// One row of `mac_settings`.
///
/// What the app owes the page: `rev` grows whenever a value, a lock, a note or the set of rows differs from the last list. A set
/// is answered in this order: apply or refuse, send the list if it changed, then the result for that `req`; when a list already
/// showed the new value and the save fails, the old value goes out before the refusal. A get is answered with the current list
/// even when `rev` has not changed. For `mac_settings_open`: `rect: null` is obeyed at once, always; a rectangle that arrives while
/// the window is not key is remembered and applied; only clicks and sets need the key window.
public struct MacSettingRow: Equatable, Sendable {
  public var key: MacSettingKey
  public var value: MacSettingValue
  public var locked: MacSettingLock?
  public var note: MacSettingNote?

  public init(_ key: MacSettingKey, _ value: MacSettingValue, locked: MacSettingLock? = nil, note: MacSettingNote? = nil) {
    self.key = key
    self.value = value
    self.locked = locked
    self.note = note
  }

  var object: [String: Any] {
    [
      "key": key.rawValue, "value": value.object, "locked": locked.map { $0.rawValue as Any } ?? NSNull(),
      "note": note.map { $0.rawValue as Any } ?? NSNull(),
    ]
  }

  /// What `NativeToWeb.validated` asks of a whole list: each value of its key's kind, each note on its key, each key once.
  static func areValid(_ rows: [MacSettingRow]) -> Bool {
    Set(rows.map(\.key)).count == rows.count
      && rows.allSatisfy { $0.value.fits($0.key) && ($0.note?.keys.contains($0.key) ?? true) }
  }
}
