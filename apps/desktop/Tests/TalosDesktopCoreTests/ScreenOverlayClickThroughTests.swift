import CoreGraphics
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Screen input: a high window that takes no click")
struct ScreenOverlayClickThroughTests {
  typealias W = ScreenPointOwnerTests

  @Test func theWholeGateAllowsAClickWhenTheServerHitsTheAllowedWindowAndRefusesWhenItHitsTheOverlay() throws {
    let r = CGRect(x: 0, y: 0, width: 400, height: 400)
    let list = [
      W.w(56, "Status", r, layer: 1000, bundle: "com.example.dictate", id: 90),
      W.w(501, "Notes Example", r, layer: 0, bundle: "com.example.notes", id: 10),
    ]
    for (hit, goes) in [(UInt32(10), true), (90, false)] {
      let input = FakeInput()
      let apps = FakeApps(front: Fx.notes)
      apps.owner = { ScreenPointWindow.owner(at: $0, in: list, hit: hit) }
      let core = Fx.core(input: input, apps: apps)
      if goes {
        #expect(try core.perform(.click(CGPoint(x: 50, y: 50)), allowedBundleIDs: ["com.example.notes"]) == 1)
        #expect(input.posted.count == 1)
      } else {
        #expect(throws: ScreenRefusal.systemArea) { try core.perform(.click(CGPoint(x: 50, y: 50)), allowedBundleIDs: ["com.example.notes"]) }
        #expect(input.posted.isEmpty)
      }
    }
  }
}
