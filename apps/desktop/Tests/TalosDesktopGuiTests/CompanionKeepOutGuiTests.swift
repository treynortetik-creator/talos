import AppKit
import Foundation
import Testing
import TalosDesktopCore
import WebKit

@testable import TalosDesktop

// A modal sheet in the page (`modal_view`) must never have him over its buttons (issue 1535). Runs only with TALOS_GUI_TESTS=1.
@MainActor
@Suite("Companion keep-out", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionKeepOutGuiTests {
  @Test func anOpenSheetMovesHimOffItAndItsClosingBringsHimBackWithoutTouchingTheSavedSpot() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    let p = try #require(fx.controller.spritePanelForTest)
    let home = p.frame
    let saved = fx.defaults.dictionaryRepresentation().filter { $0.key.hasPrefix(CompanionController.Key.posPrefix) }.count
    let sheet = home.insetBy(dx: -150, dy: -80)  // the sheet's bottom right corner is where he stands
    fx.controller.setKeepOut(sheet)
    #expect(!p.frame.intersects(sheet))
    #expect(fx.screens[0].visibleFrame.contains(p.frame))
    fx.controller.startRoundsForTest()
    #expect(!fx.controller.walkSpansPath, "no walk starts over an open sheet")
    fx.controller.setKeepOut(nil)
    #expect(p.frame == home)
    #expect(fx.defaults.dictionaryRepresentation().filter { $0.key.hasPrefix(CompanionController.Key.posPrefix) }.count == saved)
  }

  @Test func aSwitchUnderHimMovesHimOffItAndHeGoesHomeWhenItIsGone() throws {
    // issue 1581: he stood on the Seasonal looks switch
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    let p = try #require(fx.controller.spritePanelForTest)
    let home = p.frame
    let toggle = CGRect(x: home.midX - 22, y: home.midY - 12, width: 44, height: 24)
    fx.controller.setKeepOut(nil, controls: [toggle])
    #expect(!p.frame.intersects(toggle))
    #expect(fx.screens[0].visibleFrame.contains(p.frame))
    // the page scrolls: another control is under his spot, then none
    let next = toggle.offsetBy(dx: 0, dy: 20)
    fx.controller.setKeepOut(nil, controls: [next])
    #expect(!p.frame.intersects(next))
    fx.controller.setKeepOut(nil, controls: [toggle.offsetBy(dx: -600, dy: 300)])
    #expect(p.frame == home)
  }
}
