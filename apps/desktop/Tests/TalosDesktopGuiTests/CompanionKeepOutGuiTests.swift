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

  /// How a walk that began beside his saved spot can end before or after the page frees that spot.
  enum WalkEnd: CaseIterable, Sendable { case freedDuringTheWalk, freedAfterTheWalk, cutByThePointerThenFreed, freedThenCutByThePointer }

  /// A window whose place on the screen the test decides; it is never shown.
  final class CoverableWindow: NSWindow {
    var covered = false
    var holdsKey = false
    override var isVisible: Bool { true }
    override var isMiniaturized: Bool { false }
    override var isKeyWindow: Bool { holdsKey }
    override var occlusionState: NSWindow.OcclusionState { covered ? [] : .visible }
  }

  /// A signed-in page with a sheet and one button, and what the companion was last told.
  final class Told {
    var sheet: CGRect?
    var controls: [CGRect] = []
    var calls = 0
  }

  func pageInWindow() -> (WebController, CoverableWindow, Told) {
    _ = NSApplication.shared
    let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 1000, height: 700), configuration: WKWebViewConfiguration())
    let w = CoverableWindow(contentRect: wv.frame, styleMask: [.titled], backing: .buffered, defer: true)
    w.isReleasedWhenClosed = false
    w.contentView = wv
    let c = WebController()
    c.useWebViewForTest(wv, windowVisible: true, window: w)
    w.delegate = c
    let told = Told()
    c.onModalKeepOut = { sheet, _, controls in
      told.sheet = sheet
      told.controls = controls
      told.calls += 1
    }
    c.nativeMessage(.ready(signedIn: true, features: []))
    c.nativeMessage(.modalView(TerminalViewRect(x: 100, y: 100, width: 400, height: 300), composer: false))
    c.nativeMessage(.controlsView([TerminalViewRect(x: 120, y: 340, width: 80, height: 30)]))
    return (c, w, told)
  }

  func post(_ name: Notification.Name, _ w: NSWindow) { NotificationCenter.default.post(name: name, object: w) }

}
