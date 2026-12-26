import CoreGraphics
import Testing

@testable import TalosDesktopCore

/// The part of Settings the Mac draws inside the page (LOCKED): a server that was taken over can neither hide its heading nor put a button of
/// it under a click that was meant for something else.
@Suite("One Settings: the Mac's part")
struct MacSettingsPlaceTests {
  private func part(_ section: MacSettingsSection = .setup, y: Int = 100) -> MacSettingsPart {
    MacSettingsPart(
      section: section, rect: .init(x: 300, y: y, width: 500, height: 400), look: .init(mode: .dark, name: .talos, textSize: .standard), row: nil)
  }

  @Test func aPressCountsOnlyHalfASecondAfterThePartAppearedMovedOrJumped() {
    /// Laid at 0; at 10 something happens; whether a press counts at 10.4 and at 10.6.
    func after(_ change: (inout MacSettingsPlace) -> Void) -> [Bool] {
      var p = MacSettingsPlace()
      p.show(part(), jump: false, now: 0)
      change(&p)
      return [10.4, 10.6].map { p.takesPress(now: $0, resizing: false) }
    }
    #expect(after { $0.show(part(), jump: false, now: 10) } == [true, true], "nothing moved")
    #expect(after { $0.show(part(y: 120), jump: false, now: 10) } == [false, true], "it moved by itself")
    #expect(after { $0.show(part(.accounts), jump: false, now: 10) } == [false, true], "another tab")
    #expect(after { $0.show(part(), jump: true, now: 10) } == [false, true], "it went to a row")
    #expect(after { $0.hide(now: 9); $0.show(part(), jump: false, now: 10) } == [false, true], "the page hid it")
    #expect(after { $0.resized(now: 9.9); $0.hide(noRoom: true, now: 9.9); $0.show(part(y: 90), jump: false, now: 10) } == [true, true], "the person resized")
    #expect(after { $0.resized(now: 5); $0.hide(noRoom: true, now: 5); $0.show(part(), jump: false, now: 10) } == [false, true], "that was long ago")
    #expect(after { $0.hide(now: 10) } == [false, false])
  }

  @Test func aKeyPressedTooSoonStaysUselessWhileItIsHeldAndTheRoomIsWholeOrNothing() {
    var p = MacSettingsPlace()
    p.show(part(), jump: false, now: 0)
    func key(_ code: UInt16, _ now: Double, held: Bool = false, typing: Bool = false) -> Bool {
      p.takesKey(code, repeating: held, typing: typing, now: now, resizing: false)
    }
    #expect(!key(49, 0.3, typing: true) && !key(49, 0.7, held: true, typing: true) && key(0, 0.3), "letters are no press")
    #expect(key(36, 0.8) && !key(36, 0.9, held: true) && key(49, 1) && key(49, 1.1, held: true, typing: true))
    func fits(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ s: MacSettingsSection = .setup) -> Bool {
      MacSettingsPlace.frame(.init(x: x, y: y, width: w, height: h), of: s, in: CGSize(width: 1000, height: 700), flipped: true) != nil
    }
    #expect(fits(720, 500, 280, 200) && !fits(720, 500, 279, 200) && !fits(720, 500, 280, 199) && fits(0, 0, 280, 60, .agentNow) && !fits(0, 0, 280, 59, .agentNow))
    #expect(!fits(700, 100, 500, 400) && !fits(100, 500, 500, 400), "never cut to what is left of the window")
    #expect(MacSettingsPlace.asSeen([(70, 60, 44), (0, 0, 40), (70, 0, 44), (0, 50, 60)].map { CGRect(x: $0.0, y: $0.1, width: 60, height: $0.2) }) == [1, 2, 3, 0], "Tab")
  }
}
