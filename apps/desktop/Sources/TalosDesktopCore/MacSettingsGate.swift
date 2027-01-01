import Foundation

/// The rules of one Settings on the Mac, from plain inputs: what the page's list says (`rows`), and whether a change the page asks for may
/// happen (`refusal`). Nothing here reads or writes a setting; `MacSettingsBridge` in the app does.
///
/// Only the page rows are here. The rows this app draws itself have no key, so neither their values nor whether they are available can get
/// into a list, and what a row says beside its value is a code, never a sentence, a path or an account (`MacSettingLock`, `MacSettingNote`).
public enum MacSettingsGate {
  /// What this Mac says now.
  public struct Facts: Equatable, Sendable {
    public enum Awake: Equatable, Sendable { case fine, onBattery, refused }

    public var config = DesktopConfig.defaults
    public var configured = false
    /// `sdk_default` as desktop.json has it (`SdkDefault`): no field of the config.
    public var sdkDefault = false
    /// The full guards of `talos-app install-guards` are there: this switch neither replaces nor removes them.
    public var fullGuards = false
    /// The extra lock on protected files is on: it starts no agent without this check.
    public var extraLock = false
    public var loginItem = false
    public var loginPending = false
    public var dockIcon = false
    public var quitShortcut = QuitShortcut.hold
    public var awake = Awake.fine

    public var character = false
    public var wander = true
    public var mini = false
    public var replies = true
    public var seasonal = true
    public var replyBanners = false
    public var snoozed = false
    /// No art at all, so he cannot be shown. Not a few rejected clips.
    public var noArt = false
    public var micStuck = false
    public var micUnknown = false

    /// The agent runs without a window.
    public var onSdk = false
    public var sessionUp = false
    public var threadAgentsRun = false
    public var tmuxUsable = false
    /// This launch of the app runs the agent in tmux.
    public var runningTmux = false
    /// The threads a problem notice may go to.
    public var threads = ThreadChoices.Listing.unreadable

    public init() {}
  }

  /// Every page row, in the order of `MacSettingKey`.
  public static func rows(_ f: Facts) -> [MacSettingRow] {
    MacSettingKey.allCases.map { MacSettingRow($0, value($0, f), locked: lock($0, f), note: note($0, f)) }
  }

  static func value(_ key: MacSettingKey, _ f: Facts) -> MacSettingValue {
    switch key {
    case .openAtLogin: return .on(f.loginItem)
    case .openWindowAtLaunch: return .on(f.config.openWindowAtLaunch)
    case .showInDock: return .on(f.dockIcon)
    case .quitShortcut: return .quit(f.quitShortcut)
    case .keepAwakeOnAC: return f.config.awakeMode == .working ? .whileWorking : .on(f.config.keepAwakeOnAC)
    case .autoUpdate: return .on(f.config.autoUpdate)
    case .characterShow: return .on(f.character)
    case .characterWander: return .on(f.wander)
    case .characterSize: return .size(f.mini ? "mini" : "standard")
    case .characterReplies: return .on(f.replies)
    case .characterSeasonal: return .on(f.seasonal)
    case .startSessionOnLaunch: return .on(f.config.startSessionOnLaunch)
    case .autoRestart: return .on(f.config.autoRestart)
    case .keepWorking: return .on(KeepWorking.isOn(choice: f.config.host, tmuxUsable: f.tmuxUsable, onSdk: f.onSdk))
    // An id written by hand that is no thread id would make the page's whole list unreadable: it shows the default thread.
    case .notifyThread: return .thread(ThreadChoices.stored(f.config.notifyThread).flatMap { ThreadIdRule.isValid($0) ? $0 : nil })
    case .replyBanners: return .on(f.replyBanners)
    case .openTerminalOnDialog: return .on(f.config.openTerminalOnDialog)
    case .unstickMain: return .on(f.config.unstickMain)
    case .sdkDefault: return .on(f.sdkDefault)
    case .ownCheck: return .on(f.fullGuards || f.config.ownCheck == true)
    }
  }

  static func lock(_ key: MacSettingKey, _ f: Facts) -> MacSettingLock? {
    switch key {
    case .keepWorking:
      switch KeepWorking.lock(sessionUp: f.sessionUp, workersRunning: f.threadAgentsRun, helperAvailable: f.tmuxUsable, onSdk: f.onSdk) {
      case nil: return nil
      case .agentRuns: return .lockedWhileRunning
      case .threadsRun: return .lockedWhileThreadsRun
      case .agentAndThreadsRun: return .lockedWhileAgentAndThreadsRun
      case .onSdk: return .alwaysOn
      case .noHelper: return .notAvailable
      }
    // also while the person's own Stop stands: it goes along to the other side (`Supervisor.helperHoldsStop`, `sdkToCli`)
    case .sdkDefault: return f.configured ? nil : .notAvailable
    case .ownCheck: return !f.configured || f.fullGuards || (f.extraLock && f.config.ownCheck == true) ? .notAvailable : nil
    case .unstickMain, .openTerminalOnDialog: return f.onSdk ? .notAvailable : nil
    default: return nil
    }
  }

  static func note(_ key: MacSettingKey, _ f: Facts) -> MacSettingNote? {
    switch key {
    case .openAtLogin: return f.loginPending ? .loginNeedsApproval : nil
    case .keepAwakeOnAC:
      switch f.awake {
      case .fine: return nil
      case .onBattery: return .onBattery
      case .refused: return .awakeRefused
      }
    case .characterShow: return f.noArt ? .characterArtProblem : f.snoozed ? .characterSnoozed : nil
    case .characterReplies: return f.micUnknown ? .characterMicUnknown : f.micStuck ? .characterRepliesHeld : nil
    case .keepWorking:
      let pending = HostChoice.startBlock(saved: f.config.host, runningTmux: f.runningTmux, tmuxUsable: f.tmuxUsable, onSdk: f.onSdk)
      return pending == nil ? nil : .afterReopen
    default: return nil
    }
  }

  /// Whether the app answers these messages at all. Before the page said `ready` with somebody signed in, and while this Mac is signing out
  /// or being forgotten, it is silent: a page that is not the person's own is told nothing, not even a refusal.
  public static func answers(pageReady: Bool, signedIn: Bool, barred: Bool, pageFeatures: [String]) -> Bool {
    pageReady && signedIn && !barred && pageFeatures.contains(pageFeature)
  }

  /// `WEB_FEATURE_MAC_SETTINGS` (packages/protocol/src/native.ts), in the page's `ready`.
  public static let pageFeature = "mac-settings/1"
  /// `WEB_FEATURE_NETWORK_ASK`.
  public static let networkFeature = "network-ask/1"
  public static let serverFeature = "another-server/1"
  public static let phoneFeature = "phone-question/1"

  /// Why a change may not happen, or nil: go ahead. `windowIsKey`: the Talos window is in front, now. `pressed`: a person pressed this very
  /// row a moment ago and nothing has used that press yet; asked for once, for a row that needs it, whatever else would refuse the change
  /// (`WebNSWindow.takeSettingPress` spends it). No value the page sends stands in for the press.
  public static func refusal(
    _ key: MacSettingKey, _ value: MacSettingValue, _ f: Facts, windowIsKey: Bool, pressed: () -> Bool
  ) -> MacSettingReason? {
    let vouched = !key.needsPress || pressed()
    guard windowIsKey, vouched else { return .needsClick }
    if let lock = lock(key, f) { return MacSettingReason(rawValue: lock.rawValue) ?? .notAvailable }
    if case .thread(let id?) = value {
      guard f.threads.readable else { return .notAvailable }
      return f.threads.threads.contains { $0.id == id } ? nil : .unknownThread
    }
    return nil
  }
}
