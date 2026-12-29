import Foundation

/// What may become a macOS notification, and how often (DESKTOP-SPEC 6.1, D11). Pure, so it is tested without
/// UserNotifications. Every text is a fixed phrase, and this file is what enforces it: a page-requested banner is shown
/// only if its body is one of the push builder's own templates, otherwise it reads "New activity".
public struct NativeNotice: Equatable, Sendable {
  public var title: String
  public var body: String
  /// An in-app path the click opens (already an AppPath), or nil to just bring the window forward.
  public var navigate: String?
  /// Same tag = replaces the earlier banner and is rate-limited together.
  public var tag: String
  public var quiet: Bool
  /// The click opens the terminal pane (the agent needs the owner there), not the chat window.
  public var opensTerminal: Bool = false
}

public enum NotificationPolicy {
  public enum Supervisor: Equatable, Sendable {
    case needsYou  // "Talos needs you at the Mac"
    case restartedAfterCrash  // quiet
    case stoppedRestarting
    case resumeFailed, confirmFailed, blocked, couldNotStart, crashedNoRestart
    case autoRestored  // quiet: it put back the last good setup by itself
    case restoreFailed
    case restoreSkipped  // no talos-app to run it with; same weight as a failed restore
  }

  public static func notice(_ e: Supervisor, agent: String) -> NativeNotice {
    let name = cleanAgentName(agent)
    switch e {
    case .needsYou:
      return NativeNotice(
        title: name, body: "\(name) needs you at the Mac", navigate: nil, tag: "sup:needs_you", quiet: false, opensTerminal: true)
    case .restartedAfterCrash:
      return NativeNotice(
        title: name, body: "\(name) stopped and was restarted. It carried on.", navigate: nil, tag: "sup:restarted", quiet: true)
    case .stoppedRestarting:
      return NativeNotice(
        title: name, body: "\(name) keeps stopping, so Talos paused it. Open Talos to look.", navigate: nil, tag: "sup:crash_loop", quiet: false,
        opensTerminal: true)
    case .resumeFailed:
      return NativeNotice(
        title: name, body: "\(name) can't resume its conversation", navigate: nil, tag: "sup:resume_failed", quiet: false)
    case .confirmFailed:
      return NativeNotice(
        title: name, body: "\(name)'s restart wasn't confirmed", navigate: nil, tag: "sup:confirm_failed", quiet: false,
        opensTerminal: true)
    case .blocked:
      return NativeNotice(
        title: name, body: "Another agent is already using this account, so \(name) did not start", navigate: nil, tag: "sup:blocked", quiet: false)
    case .couldNotStart:
      return NativeNotice(
        title: name, body: "\(name) couldn't start", navigate: nil, tag: "sup:start_failed", quiet: false, opensTerminal: true)
    case .crashedNoRestart:
      return NativeNotice(
        title: name, body: "\(name) crashed and auto-restart is off", navigate: nil, tag: "sup:crashed", quiet: false,
        opensTerminal: true)
    case .autoRestored:
      return NativeNotice(
        title: name, body: "\(name) put back its last good setup and restarted", navigate: nil, tag: "sup:auto_restored", quiet: true)
    case .restoreFailed:
      return NativeNotice(
        title: name, body: "\(name) couldn't put back its last good setup", navigate: nil, tag: "sup:restore_failed", quiet: false,
        opensTerminal: true)
    case .restoreSkipped:
      return NativeNotice(
        title: name, body: "\(name) couldn't put back its last good setup: Talos's command is missing", navigate: nil, tag: "sup:restore_skipped",
        quiet: false, opensTerminal: true)
    }
  }

  /// The page changed a setting of this Mac (`MacSettingsBridge.apply`). Only automatic updates that went off are told: a server that was taken
  /// over needs one click anywhere in its page for that, and nobody would hear of it. No sound: mostly it is the person's own click.
  public static func pageChanged(_ key: MacSettingKey, was: Bool, now: Bool) -> NativeNotice? {
    guard key == .autoUpdate, was, !now else { return nil }
    return NativeNotice(
      title: "Talos", body: "Automatic updates are off. You can turn them on again in Settings.", navigate: nil, tag: "mac:auto_update_off", quiet: true)
  }

  /// The agent's name is plain text from config; keep it short and free of control characters.
  public static func cleanAgentName(_ s: String) -> String {
    let t = String(s.unicodeScalars.filter { $0.value >= 0x20 && $0.value != 0x7f }.prefix(40))
      .trimmingCharacters(in: .whitespaces)
    return t.isEmpty ? "Talos" : t
  }

  /// The push builder's templates (`packages/protocol/src/push.ts buildPushPayload`): the only bodies a banner may carry. A test in
  /// packages/protocol (push-text.test.ts) reads this list and fails when a template of the builder is missing from it.
  /// `<x>` is a thread label or the agent's name, short and free of control characters.
  static let phrasePatterns: [String] = [
    #"^New reply in [^\n\r]{1,40}$"#, #"^Needs you in [^\n\r]{1,40}$"#, #"^Answer ready in [^\n\r]{1,40}$"#,
    #"^Overnight: (1 item|[0-9]{1,5} items)$"#, #"^[^\n\r]{1,40}'s Mac session stopped$"#, #"^New device (pinned|connected)$"#,
    #"^Your bridge key may be in use somewhere else$"#, #"^Relay storage is nearly full$"#, #"^A scheduled job failed$"#,
    #"^Your scheduler needs you$"#, #"^[^\n\r]{1,40}'s mod stopped reporting$"#, #"^[^\n\r]{1,40}'s Mac is back$"#,
    #"^New sign-in to Talos$"#, #"^Sign-in on a device that did not prove its key$"#,
    #"^Another Mac took over your Talos bridge( at ([01][0-9]|2[0-3]):[0-5][0-9])?$"#,
    #"^A new Mac wants to take over your agent$"#, #"^Your agent moved to a new Mac\. To remove a device: Settings, Account & devices$"#,
    #"^(Done|Failed) in [^\n\r]{1,40}$"#, #"^[^\n\r]{1,40} changed a setting that affects your alerts$"#,
    #"^[^\n\r]{1,40} sent something you always allow$"#, #"^A shell on your Mac was opened$"#, #"^[^\n\r]{1,40}'s Mac disk is nearly full$"#,
    #"^That tap did not go through\. Open Talos to check\.$"#, #"^Your messages have not reached [^\n\r]{1,40} yet\. Wake its Mac today\.$"#,
    #"^Messages are waiting for a device to be paired with your Mac\. Pair it today\.$"#, #"^A card in [^\n\r]{1,40} expires soon$"#,
    #"^(Nothing new|[0-9]{1,5} repl(y|ies)(, [0-9]{1,5} cards? waiting)?|[0-9]{1,5} cards? waiting)$"#,
    #"^[0-9]{1,5} sessions are waiting on you$"#, #"^A session in [^\n\r]{1,40} is waiting on you$"#, #"^Test alert from Talos$"#,
  ]

  public static func isPushPhrase(_ body: String) -> Bool {
    guard body.utf16.count <= 80, !body.unicodeScalars.contains(where: { $0.value < 0x20 && $0 != " " }) else { return false }
    return phrasePatterns.contains { body.range(of: $0, options: .regularExpression) != nil }
  }

  /// A page-requested notification: shown only while the window is not key, only to an in-app path, and only with one of
  /// the push phrases as its body. Anything else the page sends is replaced by "New activity" (never its text).
  public static func web(title: String, body: String, navigate: String, tag: String?, windowIsKey: Bool) -> NativeNotice? {
    guard !windowIsKey, AppPath.isValid(navigate) else { return nil }
    return NativeNotice(
      title: cleanAgentName(title), body: isPushPhrase(body) ? body : "New activity", navigate: navigate,
      tag: "web:" + (tag.map { String($0.prefix(64)) } ?? navigate), quiet: false)
  }

  /// The old Mac after a move, said once. The one name in it is what the new Mac calls itself, cleaned and in quotes.
  public static func movedAway(_ m: MovedAway, quiet: Bool) -> NativeNotice {
    NativeNotice(title: m.title, body: ([m.when(), MovedAway.off].filter { !$0.isEmpty }).joined(separator: " "), navigate: nil, tag: "moved_away", quiet: quiet)
  }

  /// A new message in the chat of a Mac without a Talos server, where no page tells of it.
  public static func localMessage(agent: String, quiet: Bool) -> NativeNotice {
    NativeNotice(title: cleanAgentName(agent), body: "You have a new message.", navigate: nil, tag: "local:message", quiet: quiet)
  }

  /// Same tag within `window` seconds is dropped; a different tag is independent.
  public struct RateLimiter: Sendable {
    private var last: [String: Date] = [:]
    public let window: TimeInterval
    public init(window: TimeInterval = 60) { self.window = window }

    public mutating func allow(_ tag: String, now: Date) -> Bool {
      if let t = last[tag], now.timeIntervalSince(t) < window, now >= t { return false }
      last[tag] = now
      if last.count > 200 { last = last.filter { now.timeIntervalSince($0.value) < window } }
      return true
    }
  }
}

/// `quiet_window` and `timezone` from `$TALOS_APP_HOME/config.json` (the same fields the relay's push rules use).
/// Supervisor banners stay silent inside it, like the relay's Mac-side alarms; the menu still shows the state.
public struct QuietWindow: Equatable, Sendable {
  public var start: Int  // minutes after midnight
  public var end: Int
  public var timeZone: TimeZone

  public static func read(_ data: Data?) -> QuietWindow? {
    guard let data, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      let q = o["quiet_window"] as? [String: Any], let s = minutes(q["start"] as? String), let e = minutes(q["end"] as? String),
      let tzName = o["timezone"] as? String, let tz = TimeZone(identifier: tzName)
    else { return nil }
    return QuietWindow(start: s, end: e, timeZone: tz)
  }

  static func minutes(_ hhmm: String?) -> Int? {
    guard let t = hhmm, t.count == 5, t[t.index(t.startIndex, offsetBy: 2)] == ":", let h = Int(t.prefix(2)),
      let m = Int(t.suffix(2)), (0..<24).contains(h), (0..<60).contains(m)
    else { return nil }
    return h * 60 + m
  }

  /// start == end is no window; the window may wrap midnight.
  public func isQuiet(_ at: Date) -> Bool {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = timeZone
    let c = cal.dateComponents([.hour, .minute], from: at)
    let now = (c.hour ?? 0) * 60 + (c.minute ?? 0)
    if start == end { return false }
    return start < end ? (now >= start && now < end) : (now >= start || now < end)
  }
}
