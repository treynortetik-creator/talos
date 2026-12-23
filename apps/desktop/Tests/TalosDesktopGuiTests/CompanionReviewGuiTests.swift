import AppKit
import CoreAudio
import Foundation
import QuartzCore
import SwiftUI
import Testing
import TalosDesktopCore

@testable import TalosDesktop

// Regression tests for the review of PR #106. Real panels, real layers, real CoreAudio listeners; TALOS_GUI_TESTS=1 only.
// Nothing here plays a sound, and no test activates the app.

@MainActor
extension CompanionFixture {
  func screenB(scale: Double = 2, x: CGFloat? = nil) -> CompanionScreen {
    let v = screens[0].visibleFrame
    let f = CGRect(x: x ?? v.maxX + 100, y: v.minY, width: 900, height: 600)
    return CompanionScreen(uuid: "TEST-B", frame: f, visibleFrame: f, isPrimary: false, backingScale: scale)
  }
  /// Sleep until he has been idle for more than 30 minutes.
  func makeAsleep() {
    advance(1900)
    advance(1)
  }
  func untilWalkEnds(max: TimeInterval = 60) {  // a cap on a hang, not a claim about speed
    let start = Date()
    while controller.isWalking && Date().timeIntervalSince(start) < max { spin(0.05) }
  }
}

@MainActor
@Suite("Companion review fixes (panel)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionReviewGuiTests {
  // MARK: Rounds

  // MARK: quiet dot, ember

  // MARK: displays

  @Test func unpluggingDuringAWalkLeavesHimOnAScreenThatExists() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(start: false)
    defer { fx.done() }
    let b = fx.screenB()
    fx.screens = [fx.screens[0], b]
    fx.defaults.set([0.5, 0.5], forKey: CompanionController.Key.posPrefix + "TEST-B")
    fx.defaults.set("TEST-B", forKey: CompanionController.Key.display)
    fx.startController()
    fx.turnOn()
    let p = try #require(fx.controller.spritePanelForTest)
    fx.controller.startRoundsForTest()
    #expect(fx.controller.isWalking)
    fx.spin(0.4)
    fx.screens = [fx.screens[0]]
    fx.controller.screensChangedForTest()
    #expect(!fx.controller.isWalking)
    #expect(fx.screens[0].visibleFrame.contains(p.frame), "on the remaining display, not stranded on the removed one: \(p.frame)")
  }

  // MARK: bubbles and drag

  @Test func aDropNeverShowsAHeldBubbleThroughAMicOrQuiet() {
    _ = NSApplication.shared
    for clamp in ["mic", "quiet"] {
      let fx = CompanionFixture(enabled: true)
      defer { fx.done() }
      fx.inputs.needs = 1
      fx.advance(1)
      #expect(fx.controller.bubbleIsShowing, "\(clamp)")
      fx.controller.dragBeganForTest(right: true)
      #expect(!fx.controller.bubbleIsShowing)
      if clamp == "mic" { fx.controller.systemForTest.simulateMic(running: true) } else { fx.inputs.quiet = true; fx.advance(0.1) }
      fx.controller.dragEndedForTest()
      #expect(!fx.controller.bubbleIsShowing, "\(clamp) holds the bubble back at the drop too")
    }
  }

  @Test func aBubbleAlreadyUpWhenAMicOrQuietStartsGoesAway() {
    _ = NSApplication.shared
    for clamp in ["mic", "quiet"] {
      let fx = CompanionFixture(enabled: true)
      defer { fx.done() }
      fx.inputs.needs = 1
      fx.advance(1)
      #expect(fx.controller.bubbleIsShowing)
      if clamp == "mic" { fx.controller.systemForTest.simulateMic(running: true) } else { fx.inputs.quiet = true; fx.advance(0.1) }
      #expect(!fx.controller.bubbleIsShowing, "\(clamp) closes what is up")
    }
  }

  // MARK: sleep, snooze, rebuild

  // MARK: mic

  // MARK: colour, quiet at wake, settings link

}
