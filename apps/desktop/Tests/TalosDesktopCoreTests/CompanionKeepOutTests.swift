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

  @Test func aSpotClearOfTheSheetStaysWhereItIs() {
    let sheet = CGRect(x: 600, y: 300, width: 500, height: 400)
    let o = CGPoint(x: 1700, y: 78)
    #expect(CompanionPlacement.avoiding(o, size: size, keepOut: sheet, in: screen) == o)
  }

  @Test func aSheetOverTheDefaultSpotMovesHimClearOfItAndOnScreen() {
    let o = CompanionPlacement.defaultOrigin(size: size, in: screen)
    // the New Thread sheet: its Create button is at the sheet's bottom right, where he stands by default
    let sheet = CGRect(x: o.x - 300, y: o.y - 4, width: 340, height: 420)
    let moved = CompanionPlacement.avoiding(o, size: size, keepOut: sheet, in: screen)
    let r = CGRect(origin: moved, size: size)
    #expect(!r.intersects(sheet))
    #expect(screen.contains(r))
  }

  @Test(arguments: [
    CGRect(x: 0, y: 70, width: 400, height: 300), CGRect(x: 760, y: 300, width: 400, height: 400),
    CGRect(x: 1500, y: 700, width: 420, height: 355), CGRect(x: 1600, y: 70, width: 320, height: 200),
  ])
  func nowhereTheSheetIsLeavesHimOverIt(_ sheet: CGRect) {
    for start in [CGPoint(x: 1800, y: 78), CGPoint(x: 800, y: 400), CGPoint(x: 20, y: 90), CGPoint(x: 1700, y: 900)] {
      let r = CGRect(origin: CompanionPlacement.avoiding(start, size: size, keepOut: sheet, in: screen), size: size)
      #expect(!r.intersects(sheet), "from \(start) over \(sheet)")
      #expect(screen.contains(r))
    }
  }

  @Test func aSheetThatFillsTheScreenLeavesHimWhereHeIsRatherThanOffScreen() {
    let o = CGPoint(x: 1700, y: 78)
    #expect(CompanionPlacement.avoiding(o, size: size, keepOut: screen, in: screen) == o)
  }

  @Test func theNearestClearSpotWins() {
    let sheet = CGRect(x: 1000, y: 70, width: 800, height: 985)  // full height: only left or right of it fits
    let o = CGPoint(x: 1050, y: 300)  // near its left edge
    let moved = CompanionPlacement.avoiding(o, size: size, keepOut: sheet, in: screen)
    #expect(moved.x + size.width <= sheet.minX)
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
  func theComposerSendButtonIsClearOfHimAtTheSmallestScreen(_ start: CGPoint) throws {
    let keep = try #require(CompanionPlacement.screenRect(of: Self.composerCard, in: Self.small))
    let send = try #require(CompanionPlacement.screenRect(of: Self.sendButton, in: Self.small))
    let r = CGRect(origin: CompanionPlacement.avoiding(start, size: size, keepOut: keep, in: Self.small), size: size)
    #expect(!r.intersects(send), "from \(start)")
    #expect(Self.small.contains(r))
  }

  @Test(arguments: starts)
  func theCreateButtonOfTheNewThreadSheetIsClearOfHimAtTheSmallestScreen(_ start: CGPoint) throws {
    let keep = try #require(CompanionPlacement.screenRect(of: Self.sheet, in: Self.small))
    let create = try #require(CompanionPlacement.screenRect(of: Self.createButton, in: Self.small))
    let r = CGRect(origin: CompanionPlacement.avoiding(start, size: size, keepOut: keep, in: Self.small), size: size)
    #expect(!r.intersects(create), "from \(start)")
    #expect(Self.small.contains(r))
  }

  @Test func aWalkStartingBesideTheComposerDoesNotCrossIt() throws {
    let keep = try #require(CompanionPlacement.screenRect(of: Self.composerCard, in: Self.small))
    // raised above the composer, at his own height, the walk is clear of it
    let up = CompanionPlacement.avoiding(CompanionPlacement.defaultOrigin(size: size, in: Self.small), size: size, keepOut: keep, in: Self.small)
    let path = CompanionPlacement.roundsPath(start: up, size: size, in: Self.small)
    #expect(!path.xs.isEmpty)
    #expect(CompanionPlacement.walkClear(start: up, size: size, path: path.xs, keepOut: keep, kind: .composer))
    // from the default spot, the way out runs along the composer: declined
    let home = CompanionPlacement.defaultOrigin(size: size, in: Self.small)
    let low = CompanionPlacement.roundsPath(start: home, size: size, in: Self.small)
    #expect(!CompanionPlacement.walkClear(start: home, size: size, path: low.xs, keepOut: keep, kind: .composer))
    #expect(CompanionPlacement.walkClear(start: home, size: size, path: low.xs, keepOut: nil, kind: .composer))
  }

  /// An open sheet means no walk at all, even one that would stay clear of it (the GUI test of issue 1535): he is raised off the
  /// sheet the same way he is raised off the composer, so only the page's own word for which one it is tells them apart.
  @Test func anOpenSheetAllowsNoWalkEvenOneThatStaysClearOfIt() throws {
    // as the page says it: `modal_view` with no `composer` is a sheet
    let o = CompanionPlacement.defaultOrigin(size: size, in: Self.small)
    let sheet = CGRect(origin: o, size: size).insetBy(dx: -150, dy: -80)
    let moved = CompanionPlacement.avoiding(o, size: size, keepOut: sheet, in: Self.small)
    let path = CompanionPlacement.roundsPath(start: moved, size: size, in: Self.small)
    #expect(!path.xs.isEmpty)
    #expect(!CompanionPlacement.walkClear(start: moved, size: size, path: path.xs, keepOut: sheet, kind: .sheet))
    #expect(CompanionPlacement.walkClear(start: moved, size: size, path: path.xs, keepOut: sheet, kind: .composer), "the same rectangle as the composer is clear")
  }

  @Test func theComposerFlagIsOnlyEverTrue() {
    let rect: [String: Any] = ["x": 1, "y": 2, "width": 3, "height": 4]
    let r = TerminalViewRect(x: 1, y: 2, width: 3, height: 4)
    #expect(WebToNative.decode(["type": "modal_view", "rect": rect, "composer": true]) == .modalView(r, composer: true))
    #expect(WebToNative.decode(["type": "modal_view", "rect": rect, "composer": false]) == nil)
    #expect(WebToNative.decode(["type": "modal_view", "rect": rect, "composer": "yes"]) == nil)
  }

  // MARK: the page's rectangle on the screen

  @Test func aPageRectangleIsPlacedFromTheTopLeftOfTheWebView() {
    let web = CGRect(x: 100, y: 200, width: 1000, height: 800)  // on screen, y up
    let r = CompanionPlacement.screenRect(of: TerminalViewRect(x: 50, y: 100, width: 300, height: 200), in: web)
    #expect(r == CGRect(x: 150, y: 700, width: 300, height: 200))  // top edge 100 px under the web view's top (1000)
  }

  @Test func aPageRectangleIsCutToTheWebView() {
    let web = CGRect(x: 0, y: 0, width: 500, height: 400)
    let r = CompanionPlacement.screenRect(of: TerminalViewRect(x: 400, y: 300, width: 600, height: 600), in: web)
    #expect(r == CGRect(x: 400, y: 0, width: 100, height: 100))
    #expect(CompanionPlacement.screenRect(of: TerminalViewRect(x: 900, y: 0, width: 50, height: 50), in: web) == nil)
  }

  @Test func aPageRectangleOnADisplayLeftOfAndBelowThePrimaryKeepsItsOffsets() {
    // a web view on a second display (negative x and y, y up) and a half-point frame: the page's pixels are points, so a 2x
    // backing scale changes nothing (the conversion works in points on both sides)
    let web = CGRect(x: -1500.5, y: -300, width: 1200, height: 700)
    let r = CompanionPlacement.screenRect(of: TerminalViewRect(x: 100, y: 0, width: 200, height: 50), in: web)
    #expect(r == CGRect(x: -1400.5, y: 350, width: 200, height: 50))  // starts at the web view's top edge (400), 50 tall
  }

  @Test func aPageRectangleFlushToTheBottomRightCornerKeepsItsFullSize() {
    let web = CGRect(x: 0, y: 0, width: 1000, height: 800)
    let r = CompanionPlacement.screenRect(of: TerminalViewRect(x: 700, y: 500, width: 300, height: 300), in: web)
    #expect(r == CGRect(x: 700, y: 0, width: 300, height: 300))
  }

  @Test func anEmptyPageRectangleIsNothing() {
    let web = CGRect(x: 0, y: 0, width: 500, height: 400)
    #expect(CompanionPlacement.screenRect(of: TerminalViewRect(x: 10, y: 10, width: 0, height: 0), in: web) == nil)
  }

  // MARK: the page's message

  @Test func theModalViewMessageDecodesStrictly() {
    let rect: [String: Any] = ["x": 10, "y": 20, "width": 300, "height": 200]
    #expect(WebToNative.decode(["type": "modal_view", "rect": rect]) == .modalView(TerminalViewRect(x: 10, y: 20, width: 300, height: 200), composer: false))
    #expect(WebToNative.decode(["type": "modal_view", "rect": NSNull()]) == .modalView(nil, composer: false))
    #expect(WebToNative.decode(["type": "modal_view"]) == nil)
    #expect(WebToNative.decode(["type": "modal_view", "rect": rect, "title": "x"]) == nil)
    #expect(WebToNative.decode(["type": "modal_view", "rect": ["x": -1, "y": 0, "width": 1, "height": 1]]) == nil)
  }

  // MARK: the window re-tells the companion whenever it shows, hides or goes away (no relay in a test: read the source)

  @Test func showingTheWindowAgainTellsTheCompanionWhereTheOpenSheetIs() throws {
    let src = try ShellPaneReachTests.code("apps/desktop/Sources/TalosDesktop/WebWindow.swift")
    let start = try #require(src.range(of: "  func show() {"))
    let body = src[start.upperBound...].prefix(while: { _ in true }).components(separatedBy: "\n  }\n")[0]
    #expect(body.contains("applyModal()"), "Cmd-W then reopen with the sheet still in the page")
  }

  @Test func miniaturisingAndHidingTheAppClearTheKeepOutAndTheirUndoRestoresIt() throws {
    let modal = try ShellPaneReachTests.code("apps/desktop/Sources/TalosDesktop/WebWindowModal.swift")
    #expect(modal.contains("isMiniaturized") && modal.contains("NSApp.isHidden"))
    #expect(modal.contains("windowDidMiniaturize") && modal.contains("windowDidDeminiaturize"))
    #expect(modal.contains("NSApplication.didHideNotification") && modal.contains("NSApplication.didUnhideNotification"))
    let web = try ShellPaneReachTests.code("apps/desktop/Sources/TalosDesktop/WebWindow.swift")
    #expect(web.contains("observeAppVisibilityForModal()"))
  }
}
