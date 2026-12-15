import AppKit
import Foundation
import Testing
import TalosDesktopCore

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

  @Test func aDisplayChangeWhileASheetIsOpenKeepsHimOffIt() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    let p = try #require(fx.controller.spritePanelForTest)
    let sheet = p.frame.insetBy(dx: -150, dy: -80)
    fx.controller.setKeepOut(sheet)
    fx.controller.screensChangedForTest()
    #expect(!p.frame.intersects(sheet))
  }

  @Test func hisControlsFollowHimWhenASheetMovesHimAside() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    let p = try #require(fx.controller.spritePanelForTest)
    fx.controller.hoverForTest(true)
    fx.spin(0.3)
    #expect(fx.controller.controlsAreShowing)
    fx.controller.setKeepOut(p.frame.insetBy(dx: -150, dy: -80))
    let c = try #require(fx.controller.controlsPanelForTest)
    #expect(c.isVisible)
    #expect(!c.frame.intersects(p.frame), "the controls stay beside him, not over him")
    #expect(abs(c.frame.midX - p.frame.midX) < 200 && abs(c.frame.midY - p.frame.midY) < 200, "and not left where he was")
  }

  @Test func aWalkUnderWayStopsWhenASheetOpensAndNoTimerIsLeft() throws {
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    fx.inputs.session = .running(busy: false)
    let timersBefore = fx.controller.activeTimerCount  // a running session keeps its own deadline timer; only the walk's must go
    fx.controller.startRoundsForTest()
    #expect(fx.controller.isWalking)
    let p = try #require(fx.controller.spritePanelForTest)
    fx.controller.setKeepOut(p.frame.insetBy(dx: -150, dy: -80))
    #expect(!fx.controller.isWalking && !fx.controller.walkTimerIsLive)
    #expect(fx.controller.activeTimerCount <= timersBefore, "no walk timer outlives the walk: \(fx.controller.activeTimerCount) vs \(timersBefore)")
    #expect(!p.frame.intersects(try #require(fx.controller.keepOut)))
  }

  @Test func aWalkCutByASheetDoesNotCarryHimHomeUnderTheSheetAndHeGoesHomeAfterItCloses() throws {
    // R1-2 and R1-3: the pointer rests on him when the sheet opens, so the cut walk leaves homeAfterCutWalk set
    _ = NSApplication.shared
    let fx = CompanionFixture(enabled: true)
    defer { fx.done() }
    fx.inputs.session = .running(busy: false)
    let p = try #require(fx.controller.spritePanelForTest)
    let home = p.frame
    let timersBefore = fx.controller.activeTimerCount
    fx.controller.startRoundsForTest()
    #expect(fx.controller.isWalking)
    fx.pointer = CGPoint(x: p.frame.midX, y: p.frame.midY)
    let sheet = home.insetBy(dx: -150, dy: -80)
    fx.controller.setKeepOut(sheet)
    fx.pointer = CGPoint(x: -5000, y: -5000)
    fx.spin(0.5)  // the pointer is away: returnHomeIfOff runs, and must not take him under the sheet
    #expect(!p.frame.intersects(sheet), "R1-2")
    // R1-3: the sheet closes while the pointer is over home: he stays, then goes home once the pointer leaves
    fx.pointer = CGPoint(x: home.midX, y: home.midY)
    fx.controller.setKeepOut(nil)
    fx.pointer = CGPoint(x: -5000, y: -5000)
    fx.spin(0.5)
    #expect(p.frame == home, "R1-3: the trip home is finished once the pointer leaves")
    #expect(fx.controller.activeTimerCount <= timersBefore, "the poll for the trip home is gone once he is home")
  }
}
