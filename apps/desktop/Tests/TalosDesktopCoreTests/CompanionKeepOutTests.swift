import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

/// A modal sheet in the page must never have the companion over its buttons (issue 1535). The page says where the sheet is; the
/// placement moves him clear of it for as long as it is open, and never rewrites his saved spot.
@Suite("Companion keep-out")
struct CompanionKeepOutTests {
  let size = CompanionPlacement.standardSize

  // MARK: the smallest supported screen (issue 1416)

  /// A 1024x768-point screen, menu bar on top (24) and Dock under (70): the default 1120x780 window is cut to what is left, so the
  /// web view is the whole visible frame. The page's rectangles are in pixels from its top left.
  static let small = CGRect(x: 0, y: 70, width: 1024, height: 674)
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

  // MARK: the page's rectangle on the screen

  // MARK: the page's message

  // MARK: the window re-tells the companion whenever it shows, hides or goes away (no relay in a test: read the source)

}
