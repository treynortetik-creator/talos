import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Companion placement")
struct CompanionPlacementTests {
  let big = CompanionScreen(
    uuid: "A", frame: CGRect(x: 0, y: 0, width: 1920, height: 1080), visibleFrame: CGRect(x: 0, y: 70, width: 1920, height: 985),
    isPrimary: true)
  let ext = CompanionScreen(
    uuid: "B", frame: CGRect(x: 1920, y: 0, width: 2560, height: 1440), visibleFrame: CGRect(x: 1920, y: 0, width: 2560, height: 1415),
    isPrimary: false)
  let size = CompanionPlacement.standardSize

  @Test func theFigureAlwaysStaysFullyOnScreen() {
    for (x, y) in [(-500.0, -500.0), (5000.0, 5000.0), (1900.0, 1060.0), (0.0, 0.0)] {
      let o = CompanionPlacement.clamp(CGPoint(x: x, y: y), size: size, in: big.visibleFrame)
      #expect(big.visibleFrame.contains(CGRect(origin: o, size: size)))
    }
    for fx in [-3.0, 0, 1, 9] {
      let o = CompanionPlacement.origin(for: CompanionSpot(fx: fx, fy: fx), size: size, in: big.visibleFrame)
      #expect(big.visibleFrame.contains(CGRect(origin: o, size: size)))
    }
  }

  @Test func theSavedDisplayWinsAndAMissingOneFallsBackToThePrimary() throws {
    let spots = ["A": CompanionSpot(fx: 0, fy: 0), "B": CompanionSpot(fx: 1, fy: 1)]
    let both = try #require(CompanionPlacement.resolve(spots: spots, preferred: "B", screens: [big, ext], size: size))
    #expect(both.screen.uuid == "B")
    #expect(both.origin == CGPoint(x: ext.visibleFrame.maxX - size.width, y: ext.visibleFrame.maxY - size.height))
    let gone = try #require(CompanionPlacement.resolve(spots: spots, preferred: "B", screens: [big], size: size))
    #expect(gone.screen.uuid == "A", "display removed: the primary")
    #expect(gone.origin == CGPoint(x: 0, y: 70))
    #expect(spots["B"] == CompanionSpot(fx: 1, fy: 1), "the old display's spot is kept for when it returns")
    let back = try #require(CompanionPlacement.resolve(spots: spots, preferred: "B", screens: [big, ext], size: size))
    #expect(back.screen.uuid == "B" && back.origin == both.origin)
    #expect(CompanionPlacement.resolve(spots: [:], preferred: nil, screens: [], size: size) == nil)
    let fresh = try #require(CompanionPlacement.resolve(spots: [:], preferred: nil, screens: [ext, big], size: size))
    #expect(fresh.screen.uuid == "A", "the primary, not the first listed")
  }

}

@Suite("Mic hold")
struct MicHoldTests {

}
