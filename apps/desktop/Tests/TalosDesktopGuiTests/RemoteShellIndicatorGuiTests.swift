import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop

/// The remote shell's indicator and controller (the window the owner sees, and what closes it). Real NSPanels are made, never put on screen.
/// Runs only with TALOS_GUI_TESTS=1.
@Suite("Remote shell indicator", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct RemoteShellIndicatorGuiTests {
  private func shown(usesMenuBar: Bool = false) -> (RemoteShellIndicator, RemoteShellPanel, NSButton) {
    _ = NSApplication.shared
    let i = RemoteShellIndicator(usesMenuBar: usesMenuBar)
    i.orderFront = { _ in }
    i.show(device: "Alex's phone", since: Date(timeIntervalSince1970: 1_000))
    return (i, i.panel!, i.closeButton!)
  }

  private func mouse(_ type: NSEvent.EventType, on b: NSButton, pid: Int64 = 0, state: Int64 = PopupClickCheck.hidSystemStateId) throws -> NSEvent {
    let p = b.convert(NSPoint(x: b.bounds.midX, y: b.bounds.midY), to: nil)
    let e = try #require(
      NSEvent.mouseEvent(
        with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: b.window?.windowNumber ?? 0,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
    let cg = try #require(e.cgEvent)
    cg.setIntegerValueField(.eventSourceUnixProcessID, value: pid)
    cg.setIntegerValueField(.eventSourceStateID, value: state)
    let probe = try #require(NSEvent(cgEvent: cg)).locationInWindow
    cg.location = CGPoint(x: cg.location.x + p.x - probe.x, y: cg.location.y - (p.y - probe.y))
    return try #require(NSEvent(cgEvent: cg))
  }

  @Test func theWindowIsOutOfScreenCaptureOnEverySpaceAndTakesNoKey() throws {
    let (i, p, _) = shown()
    defer { i.hide() }
    #expect(p.sharingType == .none)
    #expect(p.collectionBehavior.contains(.canJoinAllSpaces))
    #expect(p.styleMask.contains(.nonactivatingPanel) && p.isFloatingPanel && p.level == .floating)
    #expect(!p.canBecomeKey && !p.canBecomeMain && !p.hidesOnDeactivate)
    #expect(p.defaultButtonCell == nil, "Return closes nothing")
    #expect(SyntheticInputGuard.isPromptWindow(p), "a synthetic event aimed at it is dropped")
    #expect(ScreenSecretWindows.current.contains(UInt32(p.windowNumber)), "the screen helper never captures it")
    #expect(!ActivationPolicyController.counts(p), "no Dock icon for it")
  }

  @Test func theWordsNameTheDeviceAndTheMinutesAndTheBadgeAddsClose() throws {
    var clock = Date(timeIntervalSince1970: 1_000)
    _ = NSApplication.shared
    let i = RemoteShellIndicator(usesMenuBar: false)
    i.orderFront = { _ in }
    i.now = { clock }
    i.show(device: "Alex's phone", since: clock)
    defer { i.hide() }
    #expect(i.label?.stringValue == "Remote shell open \u{00B7} Alex's phone \u{00B7} 0 min")
    clock = clock.addingTimeInterval(7 * 60 + 5)
    i.refresh()
    #expect(i.label?.stringValue == "Remote shell open \u{00B7} Alex's phone \u{00B7} 7 min")
    #expect(RemoteShellIndicator.badge(device: "Alex's phone", minutes: 7) == "Remote shell open \u{00B7} Alex's phone \u{00B7} 7 min \u{00B7} Close")
    #expect(i.closeButton?.title == "Close" && i.closeButton?.keyEquivalent == "")
  }

  @Test func aRealClickClosesOnceAndAnythingElseClosesNothing() throws {
    let (i, _, b) = shown()
    defer { i.hide() }
    var closes = 0
    i.onClose = { closes += 1 }
    var event: NSEvent?
    i.handlingEvent = { event }
    i.closePressed(b)  // an Accessibility press or AppleScript: no event
    #expect(closes == 0)
    event = try mouse(.leftMouseUp, on: b, pid: 4242)  // a click another program posted
    i.closePressed(b)
    #expect(closes == 0, "a synthetic click refuses")
    event = try mouse(.leftMouseUp, on: b, state: 0)  // posted from the combined session state
    i.closePressed(b)
    #expect(closes == 0)
    event = try mouse(.rightMouseUp, on: b)
    i.closePressed(b)
    #expect(closes == 0)
    event = try mouse(.leftMouseUp, on: b)
    i.closePressed(b)
    #expect(closes == 1, "the owner's own click")
  }

  @Test func hidingTheIndicatorTakesTheWindowAndItsCaptureEntryAway() throws {
    let (i, p, _) = shown()
    let n = UInt32(p.windowNumber)
    #expect(ScreenSecretWindows.current.contains(n))
    i.hide()
    #expect(!i.isShowing && i.panel == nil)
    #expect(!ScreenSecretWindows.current.contains(n))
    i.hide()  // twice is fine
  }

  @Test func theLiveShellIsTheLoginShellInTheHomeFolderWithNoTalosVariables() throws {
    let l = RemoteShellController.liveLaunch()
    #expect(l.execName.hasPrefix("-") && l.execName.dropFirst() == (l.executable as NSString).lastPathComponent, "argv[0] is the shell's name with a leading dash")
    #expect(l.folder == NSHomeDirectory())
    #expect(l.environment.keys.allSatisfy { !$0.hasPrefix("TALOS_") })
  }

  // MARK: a start that fails is tried again slowly, and said once

}
