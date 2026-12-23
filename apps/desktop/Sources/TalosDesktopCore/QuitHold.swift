// Ported from t3code apps/desktop/src/window/QuitHold.ts, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import Foundation

/// What ⌘Q asks for before Talos quits: Mac settings → General, "Quit with ⌘Q". Saved in the app's own defaults, like the Dock switch.
public enum QuitShortcut: String, CaseIterable, Sendable {
  /// Hold it, or press it twice quickly.
  case hold
  /// Only two quick presses; holding never quits.
  case twice
  /// No reminder: the menu gets the key, as in any other app.
  case once

  public static let defaultsKey = "quitShortcut"

  /// The saved choice; nothing saved, or a word this version does not know, is `hold`.
  public static func saved(in defaults: UserDefaults) -> QuitShortcut {
    defaults.string(forKey: defaultsKey).flatMap(QuitShortcut.init(rawValue:)) ?? .hold
  }
}

/// ⌘Q in a Talos window: one press only shows a hint; holding it, or pressing it twice quickly, quits (`QuitShortcut` picks which of these
/// count). Fed with key events and a clock, so a test runs it without a keyboard; `QuitHoldController` in the app feeds it the real ones. Times are seconds on one monotonic clock.
public struct QuitHold: Sendable {
  /// How long ⌘Q must stay down.
  public static let holdSeconds = 1.2
  /// Two presses this close together quit.
  public static let doublePressSeconds = 0.5
  /// How long the hint stays after the keys are let go, so a quick tap can still read it.
  public static let hintLingerSeconds = 1.2
  /// A plain timer never quits: macOS can drop a letter's release while ⌘ is down, so it would quit after a tap. Two things prove a hold: the
  /// keyboard's own repeats, or the release of that Q when it does come (repeats can be off, slow, or start late).
  /// Once held, the quit waits for the release, or for this long without a repeat, so no trailing repeat reaches the next app.
  static let releaseGraceSeconds = 0.6
  /// A slow repeat rate can be longer than the grace: wait at least this many of the repeats' own gaps.
  static let repeatGaps = 2.0

  public enum Key: Equatable, Sendable {
    /// Q with ⌘ and no other modifier.
    case commandQ(isRepeat: Bool)
    /// Q any other way: on its own, or with more modifiers.
    case otherQ(isRepeat: Bool)
    case other(isRepeat: Bool)
    case qUp
    /// ⌘ was let go, or another modifier joined it.
    case commandUp
    /// Keys go, or may go, somewhere else: an alert is up, or another app is in front. A Q release seen later may belong to another press.
    case interrupted
  }

  public enum Hint: Equatable, Sendable {
    /// "Hold ⌘Q or press twice to quit"
    case hold
    /// "Press ⌘Q twice to quit"
    case twice
    /// Held long enough: it quits when the keys are let go.
    case letGo
  }

  public struct Outcome: Equatable, Sendable {
    /// The key goes no further: not to the menu, not to the page.
    public var swallow = false
    public var quit = false
  }

  /// The owner's choice, changed only through `use(_:at:)`.
  public private(set) var shortcut = QuitShortcut.hold
  /// What to show now, nil for nothing.
  public private(set) var hint: Hint?
  /// When `wake(at:)` wants to be called next, nil for never.
  public var wakeAt: Double? { [watchdogAt, hideAt].compactMap { $0 }.min() }

  private var watchdogAt: Double?
  private var hideAt: Double?
  /// When the press that may still become a hold began.
  private var heldSince: Double?
  /// When ⌘ was let go during that press. If the Q's release still comes, the Q was down until then, so this is where the hold ended.
  private var commandUpAt: Double?
  private var lastPressAt: Double?
  private var lastRepeatAt: Double?
  private var repeatGap = 0.0
  private var quitOnRelease = false
  /// A ⌘Q press whose Q has not been seen coming up: its repeats are never typed, not even once ⌘ is up.
  private var qDown = false

  public init() {}

  /// Sets the owner's choice. A press made under another choice counts for nothing under the new one; a hold already proved still quits.
  public mutating func use(_ choice: QuitShortcut, at now: Double) {
    guard choice != shortcut else { return }
    _ = handle(.interrupted, at: now)
    shortcut = choice
  }

  public mutating func handle(_ key: Key, at now: Double) -> Outcome {
    switch key {
    case .qUp:
      qDown = false
      if quitOnRelease { return quitNow(swallow: false) }
      if let since = heldSince, (commandUpAt ?? now) - since >= Self.holdSeconds { return quitNow(swallow: false) }
      release(at: now)
      return Outcome()
    case .commandUp:
      if quitOnRelease {
        waitForQuiet(from: now)
      } else {
        // no quit yet, however long it was: only the Q's own release tells a hold from a tap whose release was dropped
        if commandUpAt == nil { commandUpAt = now }
        fadeHint(at: now)
      }
      return Outcome()
    case .interrupted:
      if quitOnRelease { waitForQuiet(from: now) } else { callOff(at: now) }
      return Outcome()
    case .commandQ(let isRepeat):
      // repeats of a press that was kept from the menu under another choice are still kept from it
      if shortcut == .once, !quitOnRelease, !(isRepeat && qDown) {
        qDown = false
        return Outcome()
      }
      if isRepeat {
        if let since = lastRepeatAt ?? heldSince { repeatGap = now - since }
        lastRepeatAt = now
      }
      if quitOnRelease {
        waitForQuiet(from: now)
      } else if !isRepeat {
        return pressed(at: now)
      } else if let since = heldSince, commandUpAt == nil, now - since >= Self.holdSeconds {
        heldSince = nil
        quitOnRelease = true
        hint = .letGo
        hideAt = nil
        waitForQuiet(from: now)
      }
      return Outcome(swallow: true)
    case .otherQ(let isRepeat):
      if quitOnRelease {
        waitForQuiet(from: now)
        return Outcome(swallow: true)
      }
      if isRepeat { return Outcome(swallow: qDown) }
      qDown = false
      callOff(at: now)
      return Outcome()
    case .other(let isRepeat):
      if quitOnRelease { return Outcome(swallow: true) }
      if !isRepeat { callOff(at: now) }
      return Outcome()
    }
  }

  /// The time asked for by `wakeAt` has come. True: quit now.
  public mutating func wake(at now: Double) -> Bool {
    if let at = watchdogAt, now >= at {
      if quitOnRelease { return quitNow(swallow: false).quit }
      // no repeat proved the hold in time. The hint may go, but the Q can still be down: a late repeat or its release still counts
      fadeHint(at: now)
    }
    if let at = hideAt, now >= at {
      hint = nil
      hideAt = nil
    }
    return false
  }

  private mutating func pressed(at now: Double) -> Outcome {
    qDown = true
    let previous = lastPressAt
    lastPressAt = now
    if let previous, now - previous <= Self.doublePressSeconds { return quitNow(swallow: true) }
    heldSince = shortcut == .hold ? now : nil
    commandUpAt = nil
    lastRepeatAt = nil
    repeatGap = 0
    hint = shortcut == .hold ? .hold : .twice
    hideAt = nil
    watchdogAt = now + Self.holdSeconds + Self.releaseGraceSeconds
    return Outcome(swallow: true)
  }

  private mutating func waitForQuiet(from now: Double) {
    watchdogAt = now + max(Self.releaseGraceSeconds, repeatGap * Self.repeatGaps)
  }

  /// Another key was pressed: neither a hold nor the first of two presses any more.
  private mutating func callOff(at now: Double) {
    lastPressAt = nil
    release(at: now)
  }

  private mutating func release(at now: Double) {
    heldSince = nil
    commandUpAt = nil
    lastRepeatAt = nil
    repeatGap = 0
    fadeHint(at: now)
  }

  private mutating func fadeHint(at now: Double) {
    watchdogAt = nil
    if hint != nil, hideAt == nil { hideAt = now + Self.hintLingerSeconds }
  }

  private mutating func quitNow(swallow: Bool) -> Outcome {
    let stillDown = qDown, choice = shortcut
    self = QuitHold()
    qDown = stillDown
    shortcut = choice
    return Outcome(swallow: swallow, quit: true)
  }
}
