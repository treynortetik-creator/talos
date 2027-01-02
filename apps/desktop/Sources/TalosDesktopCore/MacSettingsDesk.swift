import Foundation

/// Answers the page's one Settings: `mac_settings_get`, `mac_settings_set`, `mac_settings_open` (packages/protocol/src/native.ts). The rules
/// are `MacSettingsGate`'s; what this Mac says, how a setting is saved and how a message leaves are handed in (`Deps`), so the order of the
/// answers is tested without a window.
///
/// A row that needs a press and got none may be asked about in a box of the app's own (`Deps.ask`). The page then hears `ok` at once, which
/// only ends its waiting: the list keeps the old value until the person says yes there.
///
/// A set is answered in this order, always: apply or refuse, the list if anything in it changed, then the result for that `req`. When a list
/// already showed the new value and the save fails, the old value goes out before the refusal.
@MainActor
public final class MacSettingsDesk {
  /// What came of asking in the app's own box.
  public enum Asked: Sendable {
    /// The box is up.
    case box
    /// A click that is no press was seen on the row, and no box may come up now.
    case notNow
    /// Nothing was seen on the row: an older page, or no click at all.
    case noPress
  }

  public struct Deps {
    /// `MacSettingsGate.answers`, with the app's own switch for all of this. False: silence.
    public var answers: () -> Bool
    /// What this Mac says now; nil when it cannot tell (silence then, never made-up values). The threads are read only for a change of that row.
    public var facts: (_ changing: MacSettingKey?) -> MacSettingsGate.Facts?
    public var windowIsKey: () -> Bool
    /// Spends the person's press on the row of this key.
    public var takePress: (MacSettingKey) -> Bool
    /// Changes the setting; `then` once, with whether it was kept. `pressed`: the person pressed this row, or said yes in the box.
    public var apply: (MacSettingKey, MacSettingValue, _ pressed: Bool, _ then: @escaping @MainActor @Sendable (Bool) -> Void) -> Void
    /// Asks in the app's own box; `yes` is called if the person says yes there, and never otherwise.
    public var ask: (MacSettingKey, MacSettingValue, _ yes: @escaping @MainActor () -> Void) -> Asked
    public var send: (NativeToWeb) -> Void
    /// Runs it that many seconds from now, on the main thread.
    public var after: (Double, @escaping @MainActor @Sendable () -> Void) -> Void
    /// `part` was asked for, changed or taken away: lay it out again, at once.
    public var partChanged: () -> Void

    public init(
      answers: @escaping () -> Bool, facts: @escaping (MacSettingKey?) -> MacSettingsGate.Facts?, windowIsKey: @escaping () -> Bool,
      takePress: @escaping (MacSettingKey) -> Bool,
      apply: @escaping (MacSettingKey, MacSettingValue, Bool, @escaping @MainActor @Sendable (Bool) -> Void) -> Void,
      ask: @escaping (MacSettingKey, MacSettingValue, @escaping @MainActor () -> Void) -> Asked = { _, _, _ in .noPress },
      send: @escaping (NativeToWeb) -> Void, after: @escaping (Double, @escaping @MainActor @Sendable () -> Void) -> Void,
      partChanged: @escaping () -> Void = {}
    ) {
      self.answers = answers
      self.facts = facts
      self.windowIsKey = windowIsKey
      self.takePress = takePress
      self.apply = apply
      self.ask = ask
      self.send = send
      self.after = after
      self.partChanged = partChanged
    }
  }

  /// The page waits 5 s for an answer (`MAC_WAIT_MS`, apps/web thismac/store.ts); a save that takes longer than this is refused before that.
  public static let longestSave = 4.0

  private let deps: Deps
  /// The last list that went out, and its number. The number only grows while the app runs.
  private var sent: [MacSettingRow]?
  private var rev = 0
  private var nextSave = 0
  /// Saves that were refused for taking too long, with the value from before: the page shows that one until the save is over.
  private var slow: [Int: (key: MacSettingKey, value: MacSettingValue)] = [:]

  /// The room the page left for the part this app draws, nil while it must be hidden. Remembered while the window is not in front.
  public private(set) var part: MacSettingsPart?

  public init(deps: Deps) { self.deps = deps }

  public func get() {
    guard deps.answers(), let rows = rows() else { return }
    if rows != sent { rev += 1 }
    sent = rows
    deps.send(.macSettings(rev: rev, rows: rows))
  }

  /// The list again if anything in it is different now, once the page has asked for one. Called after every change and once a second, so a
  /// change made anywhere (a menu, the phone, System Settings) reaches the page.
  public func refresh() {
    guard sent != nil, deps.answers(), let rows = rows(), rows != sent else { return }
    rev += 1
    sent = rows
    deps.send(.macSettings(rev: rev, rows: rows))
  }

  public func set(req: String, key: MacSettingKey, value: MacSettingValue) {
    guard deps.answers(), let facts = deps.facts(key) else { return }
    // the person's press on this row is spent here, whatever comes of the request
    let pressed = (key.needsPress || key == .keepAwakeOnAC) && deps.takePress(key)
    guard deps.windowIsKey() else { return answer(req, .needsClick) }
    if let why = MacSettingsGate.blocked(key, value, facts) { return answer(req, why) }
    let before = MacSettingsGate.value(key, facts)
    // keeping the Mac awake also sets Talos to open at login, which takes the person's yes
    if !pressed, key.needsPress || (key == .keepAwakeOnAC && value != .on(false) && !facts.loginItem) {
      if value == before { return answer(req, nil) }
      switch deps.ask(key, value, confirmed(key, value, before: before)) {
      case .box: return answer(req, nil)
      case .notNow: return answer(req, .needsClick)
      case .noPress where key.needsPress: return answer(req, .needsClick)
      case .noPress: break  // an older page: only the sleep changes
      }
    }
    let id = nextSave
    nextSave += 1
    let saving = Saving()
    deps.apply(key, value, pressed) { [weak self] kept in
      guard !saving.over else { return }
      saving.over = true
      guard let self else { return }
      if saving.answered {
        self.slow[id] = nil
        self.refresh()
      } else {
        self.answer(req, kept ? nil : .couldNotSave)
      }
    }
    guard !saving.over else { return }
    refresh()
    deps.after(Self.longestSave) { [weak self] in
      guard let self, !saving.over else { return }
      saving.answered = true
      self.slow[id] = (key, before)
      self.answer(req, .couldNotSave)
    }
  }

  /// The yes in the box: the row is read again, and nothing changes if its value or its lock is no longer what it was when the box came up.
  private func confirmed(_ key: MacSettingKey, _ value: MacSettingValue, before: MacSettingValue) -> @MainActor () -> Void {
    { [weak self] in
      guard let self, deps.answers(), let now = deps.facts(key), MacSettingsGate.value(key, now) == before,
        MacSettingsGate.blocked(key, value, now) == nil
      else { return }
      deps.apply(key, value, true) { [weak self] _ in self?.refresh() }
      refresh()
    }
  }

  /// `rect: nil` is obeyed at once, whoever asks and whatever else is true. A room is kept only for a page that is answered.
  public func open(_ section: MacSettingsSection, rect: TerminalViewRect?, look: MacSettingsLook, row: MacSettingsNativeRow?, enter: Bool = false) {
    defer { deps.partChanged() }
    enters = false
    guard let rect, deps.answers() else {
      part = nil
      return
    }
    part = MacSettingsPart(section: section, rect: rect, look: look, row: row)
    enters = enter
  }

  /// The page asked for the keyboard to go into the part, once.
  private var enters = false
  public func takeEnter() -> Bool {
    defer { enters = false }
    return enters
  }

  /// The row to go to, once: a later look at the same part jumps nowhere.
  public func takeRow() -> MacSettingsNativeRow? {
    defer { part?.row = nil }
    return part?.row
  }

  /// The page is gone (a new document, a crash, a sign-out, another server): nothing it asked for stands.
  public func pageGone() {
    part = nil
    sent = nil
    deps.partChanged()
  }

  private final class Saving {
    var over = false
    var answered = false
  }

  private func answer(_ req: String, _ why: MacSettingReason?) {
    refresh()
    guard deps.answers() else { return }
    deps.send(.macSettingsResult(req: req, reason: why))
  }

  private func rows() -> [MacSettingRow]? {
    guard var rows = deps.facts(nil).map(MacSettingsGate.rows) else { return nil }
    // the oldest first: of two slow saves of one row, the value from before both of them shows
    for (_, old) in slow.sorted(by: { $0.key > $1.key }) {
      if let i = rows.firstIndex(where: { $0.key == old.key }) { rows[i].value = old.value }
    }
    return rows
  }
}

/// What the page asked to have drawn, and where (`mac_settings_open`).
public struct MacSettingsPart: Equatable, Sendable {
  public var section: MacSettingsSection
  public var rect: TerminalViewRect
  public var look: MacSettingsLook
  /// The row to scroll to and highlight, once.
  public var row: MacSettingsNativeRow?
}
