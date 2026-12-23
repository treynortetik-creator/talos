// Ported from t3code apps/desktop/src/window/QuitHold.test.ts, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import Foundation
import Testing

@testable import TalosDesktopCore

/// ⌘Q in a Talos window: one press only shows the hint, a hold or a second press quits.
@Suite("Hold Command-Q to quit")
struct QuitHoldTests {
  /// The state machine with a clock of its own; times are in seconds.
  private final class Harness {
    var hold = QuitHold()
    var now = 100.0
    var quits = 0

    init(_ choice: QuitShortcut = .hold) { hold.use(choice, at: now) }

    @discardableResult
    func send(_ key: QuitHold.Key) -> Bool {
      let r = hold.handle(key, at: now)
      if r.quit { quits += 1 }
      return r.swallow
    }

    /// Moves its own clock on (no real waiting), waking the machine whenever it asked to be woken.
    func advance(_ seconds: Double) {
      let end = now + seconds
      while let at = hold.wakeAt, at <= end {
        now = at
        if hold.wake(at: at) { quits += 1 }
      }
      now = end
    }

    /// The keyboard's own repeats while ⌘Q stays down.
    func holdFor(_ seconds: Double, every step: Double = 0.1) {
      for _ in 0..<Int((seconds / step).rounded()) {
        advance(step)
        #expect(send(.commandQ(isRepeat: true)), "a repeat reached the menu")
      }
    }
  }

  @Test func onePressOnlyShowsTheHintAndTheHintGoesAway() {
    let h = Harness()
    #expect(h.send(.commandQ(isRepeat: false)), "the press must not reach the menu's Quit")
    #expect(h.hold.hint == .hold)
    h.advance(0.08)
    #expect(!h.send(.qUp))
    #expect(h.hold.hint == .hold, "a quick tap still leaves time to read the hint")
    h.advance(5)
    #expect(h.hold.hint == nil && h.hold.wakeAt == nil && h.quits == 0)
  }

  /// One ⌘Q held for `held` seconds on a keyboard whose first repeat comes after `delay` (nil: repeats are off), the next ones every `rate`.
  private func press(_ h: Harness, held: Double, delay: Double?, rate: Double, first: Bool = true) {
    if first { h.send(.commandQ(isRepeat: false)) }
    let start = h.now
    var next = delay ?? .infinity
    while next < held {
      h.advance(start + next - h.now)
      #expect(h.send(.commandQ(isRepeat: true)), "a repeat reached the menu")
      next += rate
    }
    h.advance(start + held - h.now)
  }

  private static let keyboards: [(delay: Double?, rate: Double)] = [
    (nil, 1), (0.225, 0.03), (0.5, 0.083), (0.5, 2), (1, 1), (1.41, 0.1), (1.8, 0.1), (1.9, 0.5), (3, 2),
  ]

  @Test func aHoldQuitsWhateverTheKeyboardsRepeatsDo() {
    for k in Self.keyboards {
      for held in [1.21, 1.35, 1.79, 1.85, 2.5, 3.1, 5, 20] {
        for commandFirst in [false, true] {
          let h = Harness()
          press(h, held: held, delay: k.delay, rate: k.rate)
          #expect(h.quits == 0, "still down: \(k) \(held)")
          if commandFirst {
            h.send(.commandUp)
            h.advance(0.05)
          }
          h.send(.qUp)
          h.advance(10)
          #expect(h.quits == 1, "\(k) held \(held), Command first: \(commandFirst)")
        }
      }
    }
  }

  @Test func aShortPressNeverQuitsWhateverTheKeyboardsRepeatsDo() {
    for k in Self.keyboards {
      for held in [0.03, 0.3, 0.9, 1.19] {
        // how it ends: Q first, ⌘ first with the Q kept down, or a Q release macOS dropped while ⌘ stayed down
        let endings: [[QuitHold.Key]] = [[.qUp, .commandUp], [.commandUp, .qUp], [.commandUp]]
        for keys in endings {
          let h = Harness()
          press(h, held: held, delay: k.delay, rate: k.rate)
          for key in keys {
            h.send(key)
            h.advance(3)
          }
          h.advance(10)
          #expect(h.quits == 0 && h.hold.hint == nil && h.hold.wakeAt == nil, "\(k) held \(held), \(keys)")
        }
      }
    }
  }

  @Test func aQuickSecondPressQuitsAndASlowOneDoesNot() {
    let h = Harness()
    h.send(.commandQ(isRepeat: false))
    h.send(.qUp)
    h.advance(QuitHold.doublePressSeconds + 0.1)
    h.send(.commandQ(isRepeat: false))
    #expect(h.quits == 0)
    h.send(.qUp)
    h.advance(QuitHold.doublePressSeconds - 0.1)
    h.send(.commandQ(isRepeat: false))
    #expect(h.quits == 1)
  }

  @Test func typingIsLeftAloneAndCallsOffAQuit() {
    let h = Harness()
    #expect(!h.send(.otherQ(isRepeat: false)) && !h.send(.otherQ(isRepeat: true)) && !h.send(.other(isRepeat: false)))
    #expect(h.hold.hint == nil)
    h.send(.commandQ(isRepeat: false))
    #expect(!h.send(.other(isRepeat: false)))
    h.advance(0.1)
    h.send(.commandQ(isRepeat: false))
    #expect(h.quits == 0, "a key in between means it was not a double press")
  }

  // MARK: the owner's choice (Mac settings, "Quit with ⌘Q")

  private static let endings: [[QuitHold.Key]] = [[.qUp, .commandUp], [.commandUp, .qUp], [.commandUp], [.qUp]]

  @Test func withPressTwiceTheSecondQuickPressQuitsEveryTime() {
    // the Q release between the presses may be dropped by macOS
    for dropped in [false, true] {
      let h = Harness(.twice)
      for round in 1...2 {
        h.send(.commandQ(isRepeat: false))
        h.advance(0.1)
        if !dropped { h.send(.qUp) }
        h.advance(QuitHold.doublePressSeconds - 0.2)
        #expect(h.quits == round - 1)
        #expect(h.send(.commandQ(isRepeat: false)), "the app quits by itself, not through the menu as well")
        #expect(h.quits == round, "the choice outlives a quit that was called off")
        h.send(.qUp)
        h.advance(3)
      }
      h.send(.commandQ(isRepeat: false))
      h.send(.qUp)
      h.advance(QuitHold.doublePressSeconds + 0.1)
      h.send(.commandQ(isRepeat: false))
      #expect(h.quits == 2, "too slow for a double press")
    }
  }

  @Test func atOnceLeavesEveryKeyToTheMenuAndShowsNothing() {
    let h = Harness(.once)
    let keys: [QuitHold.Key] = [
      .commandQ(isRepeat: false), .commandQ(isRepeat: true), .qUp, .commandUp, .otherQ(isRepeat: false), .other(isRepeat: false),
    ]
    for key in keys + keys {
      #expect(!h.send(key), "\(key) was kept from the menu")
      #expect(h.hold.hint == nil && h.hold.wakeAt == nil)
      h.advance(0.1)
    }
    h.advance(5)
    #expect(h.quits == 0, "the menu quits, not this")
  }

}
