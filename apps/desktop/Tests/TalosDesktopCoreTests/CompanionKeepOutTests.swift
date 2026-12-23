import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

/// A modal sheet in the page must never have the companion over its buttons (issue 1535). The page says where the sheet is; the
/// placement moves him clear of it for as long as it is open, and never rewrites his saved spot.
@Suite("Companion keep-out")
struct CompanionKeepOutTests {
  let screen = CGRect(x: 0, y: 70, width: 1920, height: 985)
  let size = CompanionPlacement.standardSize

  @Test func aSheetOverTheDefaultSpotMovesHimClearOfItAndOnScreen() {
    let o = CompanionPlacement.defaultOrigin(size: size, in: screen)
    // the New Thread sheet: its Create button is at the sheet's bottom right, where he stands by default
    let sheet = CGRect(x: o.x - 300, y: o.y - 4, width: 340, height: 420)
    let moved = CompanionPlacement.avoiding(o, size: size, keepOut: sheet, in: screen)
    let r = CGRect(origin: moved, size: size)
    #expect(!r.intersects(sheet))
    #expect(screen.contains(r))
  }

  // MARK: the smallest supported screen (issue 1416)

  /// A 1024x768-point screen, menu bar on top (24) and Dock under (70): the default 1120x780 window is cut to what is left, so the
  /// web view is the whole visible frame. The page's rectangles are in pixels from its top left.
  static let small = CGRect(x: 0, y: 70, width: 1024, height: 674)
  static let composerCard = TerminalViewRect(x: 272, y: 548, width: 736, height: 118)  // bottom 8 above the window's foot
  static let sendButton = TerminalViewRect(x: 956, y: 560, width: 44, height: 44)
  static let sheet = TerminalViewRect(x: 252, y: 127, width: 520, height: 420)
  static let createButton = TerminalViewRect(x: 656, y: 495, width: 100, height: 36)

  /// He starts where he likes to stand (default), or anywhere else he may be saved.
  static let starts: [CGPoint] = {
    let d = CompanionPlacement.defaultOrigin(size: CompanionPlacement.standardSize, in: small)
    return [d, CGPoint(x: 700, y: 78), CGPoint(x: 880, y: 300), CGPoint(x: 300, y: 560), CGPoint(x: 920, y: 600)]
  }()

  @Test(arguments: starts)
  func theCreateButtonOfTheNewThreadSheetIsClearOfHimAtTheSmallestScreen(_ start: CGPoint) throws {
    let keep = try #require(CompanionPlacement.screenRect(of: Self.sheet, in: Self.small))
    let create = try #require(CompanionPlacement.screenRect(of: Self.createButton, in: Self.small))
    let r = CGRect(origin: CompanionPlacement.avoiding(start, size: size, keepOut: keep, in: Self.small), size: size)
    #expect(!r.intersects(create), "from \(start)")
    #expect(Self.small.contains(r))
  }

  // MARK: the page's buttons, switches and links (issue 1581)

  /// The reported places, in a window that fills the smallest screen: what stands under him by default, and what is around it.
  static let reported: [(String, [TerminalViewRect])] = [
    ("Remove", [TerminalViewRect(x: 930, y: 610, width: 60, height: 24), TerminalViewRect(x: 930, y: 540, width: 60, height: 24)]),
    ("Ask Talos", [TerminalViewRect(x: 880, y: 620, width: 124, height: 40), TerminalViewRect(x: 272, y: 520, width: 736, height: 68)]),
    ("the Seasonal looks switch", [TerminalViewRect(x: 950, y: 600, width: 44, height: 24), TerminalViewRect(x: 290, y: 600, width: 110, height: 20)]),
    ("the gear and Edit of a job", [TerminalViewRect(x: 900, y: 590, width: 32, height: 32), TerminalViewRect(x: 940, y: 590, width: 44, height: 32)]),
  ]

  // MARK: the page's rectangle on the screen

  // MARK: the page's message

  // MARK: the window re-tells the companion whenever it shows, hides or goes away (no relay in a test: read the source)

}
