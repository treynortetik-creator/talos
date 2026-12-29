// Ported from t3code apps/desktop/src/window/QuitHold.test.ts, commit e783df705d01577366c19e6bb2743c1386b07261, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Hold Command-Q to quit")
struct QuitHoldTests {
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

    func advance(_ seconds: Double) {
      let end = now + seconds
      while let at = hold.wakeAt, at <= end {
        now = at
        if hold.wake(at: at) { quits += 1 }
      }
      now = end
    }
  }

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
}
