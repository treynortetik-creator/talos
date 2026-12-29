import AppKit
import Foundation
import Testing
import TalosDesktopCore
import WebKit
@testable import TalosDesktop

/// What the Talos window does with the terminal room the page asks for: when the view opens and when it must close. The web
/// view is in no window and no window is ever shown, so nothing appears on screen. Needs TALOS_GUI_TESTS=1.
@MainActor
@Suite("Terminal view and the web window", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct TerminalViewWiringGuiTests {
  let room = TerminalViewRect(x: 240, y: 0, width: 900, height: 700)

  /// A controller whose view is an 1200 x 800 web view in no window. The terminal has no supervisor: it shows a note.
  func make(visible: Bool = true) -> (WebController, WKWebView) {
    let c = WebController()
    let wv = WKWebView(frame: CGRect(x: 0, y: 0, width: 1200, height: 800), configuration: WKWebViewConfiguration())
    c.useWebViewForTest(wv, windowVisible: visible)
    return (c, wv)
  }

  func opened(visible: Bool = true) -> (WebController, WKWebView) {
    let (c, wv) = make(visible: visible)
    c.nativeMessage(.ready(signedIn: true, features: []))
    c.nativeMessage(.terminalView(room, session: "main"))
    return (c, wv)
  }

  @Test func aPageThatAsksBeforeItIsReadyOrSignedInOpensNothingUntilItIs() {
    let (c, _) = make()
    c.nativeMessage(.terminalView(room, session: "main"))
    #expect(!c.terminal.isOpen, "not ready yet")
    c.nativeMessage(.ready(signedIn: false, features: []))
    #expect(!c.terminal.isOpen, "ready but not signed in")
    c.nativeMessage(.ready(signedIn: true, features: []))
    #expect(c.terminal.isOpen, "signed in, and the room it asked for is still its latest word")
  }

  @Test func signingOutFromTheMacClosesItAtOnceAndAMessageDuringTheLogoutCannotReopenIt() async throws {
    let (c, _) = opened()
    c.configure(relay: RelayOrigin(try #require(URL(string: "http://127.0.0.1:9"))))
    var done = false
    let out = Task { @MainActor in
      await c.signOut()
      done = true
    }
    await Task.yield()  // signOut runs to the logout request and waits there
    #expect(!done, "still waiting on the logout")
    #expect(!c.terminal.isOpen)
    #expect(c.terminalRect == nil)
    c.nativeMessage(.terminalView(room, session: "main"))
    #expect(!c.terminal.isOpen, "the page is still alive during the logout and may ask again")
    let end = Date().addingTimeInterval(10)
    while !done, Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
    out.cancel()
  }
}
