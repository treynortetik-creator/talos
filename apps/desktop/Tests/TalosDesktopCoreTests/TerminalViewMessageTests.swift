import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

/// `terminal_view`: the page says where it left room for the agent terminal. The page is the less trusted side.
@Suite("Terminal view message")
struct TerminalViewMessageTests {
  /// A room small enough for the placement tests below; the real minimum comes from the viewer's font.
  let small = CGSize(width: 160, height: 100)
  let good: [String: Any] = ["type": "terminal_view", "rect": ["x": 240, "y": 0, "width": 880, "height": 780]]

  @Test func theTerminalIsPlacedInsideTheWebViewWhateverThePageSays() {
    let size = CGSize(width: 1000, height: 700)
    // AppKit's origin is the bottom left: a rectangle at the top of the page sits at the top of the view
    let top = TerminalViewRect(x: 240, y: 0, width: 700, height: 600)
    #expect(top.frame(in: size, flipped: false, minimum: small) == CGRect(x: 240, y: 100, width: 700, height: 600))
    #expect(top.frame(in: size, flipped: true, minimum: small) == CGRect(x: 240, y: 0, width: 700, height: 600))
    // a page that claims more than the window has is cut to the window
    let big = TerminalViewRect(x: 240, y: 0, width: 20_000, height: 20_000)
    #expect(big.frame(in: size, flipped: true, minimum: small) == CGRect(x: 240, y: 0, width: 760, height: 700))
    // a rectangle wholly outside the window is nothing
    #expect(TerminalViewRect(x: 5_000, y: 0, width: 800, height: 600).frame(in: size, flipped: true, minimum: small) == nil)
    #expect(TerminalViewRect(x: 0, y: 5_000, width: 800, height: 600).frame(in: size, flipped: true, minimum: small) == nil)
  }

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
