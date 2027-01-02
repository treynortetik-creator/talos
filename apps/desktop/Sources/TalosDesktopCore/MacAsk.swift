import Foundation

/// The words of the box the app asks in (`MacAskPanel`). Every word is the app's own: of the page's request only the row's key is used, and
/// the direction is the change the app itself is about to make.
public struct MacAskText: Equatable, Sendable {
  public let title, line, yes, no: String
  public init(title: String, line: String, yes: String, no: String) {
    (self.title, self.line, self.yes, self.no) = (title, line, yes, no)
  }
}

public enum MacAskWords {
  /// nil: this change is never asked about.
  public static func of(_ key: MacSettingKey, _ value: MacSettingValue, onSdk: Bool) -> MacAskText? {
    let on = value != .on(false)
    guard let line = line(key, value, on, onSdk) else { return nil }
    return MacAskText(title: key.title, line: line, yes: on ? "Turn on" : "Turn off", no: "Cancel")
  }

  /// The question before "Protect Talos's own settings" restarts a busy agent, and what is said when the answer is "Not now".
  public static let restart = MacAskText(
    title: RestartAgentMenu.busyTitle, line: RestartAgentMenu.busyWarning, yes: MacWords.restartAgent, no: "Not now")
  public static let restartLater = "\u{201C}\(MacSettingKey.ownCheck.title)\u{201D} counts after your agent's next restart."

  private static func line(_ key: MacSettingKey, _ value: MacSettingValue, _ on: Bool, _ onSdk: Bool) -> String? {
    switch key {
    case .openAtLogin: return on ? "Talos opens by itself each time you log in to this Mac." : "Talos no longer opens by itself when you log in."
    case .autoUpdate:
      return on
        ? "Talos installs new versions by itself. A busy agent gets three minutes, then it is interrupted."
        : "Talos no longer installs new versions by itself."
    case .startSessionOnLaunch:
      if on { return "Your agent starts when Talos opens." }
      return onSdk
        ? "After you quit Talos and stop your agent, it stays off until you start it."
        : "Your agent does not start when Talos opens. If it is already running, Talos still connects to it."
    case .autoRestart:
      return on
        ? "Talos starts your agent again if it stops by itself. After many crashes in a row it stays off."
        : "If your agent stops by itself, it stays off until you start it."
    case .keepWorking: return on ? "Your agent keeps working after you quit Talos." : "Your agent stops when you quit Talos."
    case .unstickMain:
      return on ? "If your agent hangs on a message, Talos presses Esc once and sends it again." : "If your agent hangs on a message, Talos only tells you."
    case .sdkDefault:
      return on
        ? "Your agent and threads run inside Talos, without a window. A busy one moves when it is done."
        : "Your agent and threads run in a window again. A busy one moves when it is done."
    case .ownCheck:
      return "Your agent \(on ? "can't" : "can") change Talos's switches and schedules by itself. If it is running, it restarts."
    case .keepAwakeOnAC:
      guard on else { return nil }
      let awake = value == .whileWorking ? "while your agent works" : "while it is plugged in"
      return "Your Mac stays awake \(awake). Talos also opens by itself when you log in."
    case .openWindowAtLaunch, .showInDock, .quitShortcut, .characterShow, .characterWander, .characterSize, .characterReplies,
      .characterSeasonal, .notifyThread, .replyBanners, .openTerminalOnDialog:
      return nil
    }
  }
}

/// When the box may come up, when a press on it counts and when it is over.
public struct MacAskRules: Sendable {
  /// A press counts this long after the box came up, moved, changed size or came to the front.
  public static let settle = 0.5
  /// The box goes by itself.
  public static let lifetime = 60.0
  /// After a Cancel no box comes up for the page this long; after `most` of them with no yes between, none for `longPause`.
  public static let pause = 10.0
  public static let most = 3
  public static let longPause = 600.0

  /// The Talos window as it is now.
  public struct Window: Sendable {
    public var signedIn, key, visible, minimised, sheetOrModal, pageSheet, coverUp: Bool
    public init(signedIn: Bool, key: Bool, visible: Bool, minimised: Bool, sheetOrModal: Bool, pageSheet: Bool, coverUp: Bool) {
      (self.signedIn, self.key, self.visible, self.minimised) = (signedIn, key, visible, minimised)
      (self.sheetOrModal, self.pageSheet, self.coverUp) = (sheetOrModal, pageSheet, coverUp)
    }
  }

  private var up: (since: Double, laid: Double)?
  private var cancels = 0
  private var quietUntil = 0.0

  public init() {}

  /// true: the box is up from now. `fromPage`: a press in the page asks, so the rules about Cancel hold; the app's own question has none.
  public mutating func mayOpen(_ w: Window, fromPage: Bool = true, now: Double) -> Bool {
    guard up == nil, w.signedIn, w.key, w.visible, !w.minimised, !w.sheetOrModal, !w.pageSheet, !w.coverUp,
      !fromPage || now >= quietUntil
    else { return false }
    up = (now, now)
    return true
  }

  public mutating func laid(now: Double) { up?.laid = now }

  /// Whether a press that began at `began` counts.
  public func takesPress(began: Double, now: Double) -> Bool {
    guard let up, !isOver(now: now) else { return false }
    return began >= up.laid + Self.settle
  }

  /// The person chose a button of a box the page asked for.
  public mutating func answered(yes: Bool, now: Double) {
    closed()
    cancels = yes ? 0 : cancels + 1
    guard !yes else { return }
    quietUntil = now + (cancels < Self.most ? Self.pause : Self.longPause)
    if cancels >= Self.most { cancels = 0 }
  }

  /// The box went without an answer that counts against the page.
  public mutating func closed() { up = nil }

  public mutating func windowOpenedAgain() { (cancels, quietUntil) = (0, 0) }

  public func isOver(now: Double) -> Bool { up.map { now - $0.since >= Self.lifetime } ?? false }
}
