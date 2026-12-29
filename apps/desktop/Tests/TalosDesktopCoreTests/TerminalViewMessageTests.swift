import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Terminal view message")
struct TerminalViewMessageTests {
  let small = CGSize(width: 160, height: 100)

  @Test func theTerminalShowsOnlyForASignedInLoadedPageAndAWindowOnScreen() {
    let size = CGSize(width: 1000, height: 700)
    let asked = TerminalViewRect(x: 240, y: 0, width: 700, height: 600)
    func place(
      _ r: TerminalViewRect? = asked, ready: Bool = true, signedIn: Bool = true, visible: Bool = true
    ) -> CGRect? {
      TerminalViewRect.placement(asked: r, pageReady: ready, signedIn: signedIn, windowVisible: visible, in: size, flipped: true, minimum: small)
    }
    #expect(place() == CGRect(x: 240, y: 0, width: 700, height: 600))
    #expect(place(nil) == nil, "the page is not on the Terminal screen")
    #expect(place(ready: false) == nil, "a page that is loading or gone")
    #expect(place(signedIn: false) == nil, "a page that is not signed in cannot open the terminal")
    #expect(place(visible: false) == nil, "a hidden window keeps no viewer")
  }
}
