import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop

// The update banner and window, with the real AppKit pieces. Runs only with TALOS_GUI_TESTS=1. Nothing here activates the app.

@MainActor
@Suite("Update window and banner (real AppKit)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct UpdateWindowGuiTests {
  func buttons(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? [] + v.subviews.flatMap(buttons) }

  func host(_ c: UpdateController) -> (NSWindow, NSView) {
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 440, height: 250), styleMask: [.titled], backing: .buffered, defer: true)
    let h = NSHostingView(rootView: UpdateWindow(controller: c))
    w.contentView = h
    h.layoutSubtreeIfNeeded()
    return (w, h)
  }

  func returnKey(_ w: NSWindow) -> NSEvent {
    NSEvent.keyEvent(
      with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: w.windowNumber, context: nil, characters: "\r",
      charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36)!
  }

  @Test func returnOnTheWindowDoesNothingAndUpdateNowNeedsARealClick() {
    _ = NSApplication.shared
    let c = UpdateController()
    c.orderFront = { _ in }
    c.apply(.ready(version: "0.1.5"))  // the pending state: the window offers Update now
    let (w, root) = host(c)
    let all = buttons(root)
    let update = try! #require(all.first { $0.title == "Install" })
    #expect(update.keyEquivalent.isEmpty && w.defaultButtonCell == nil, "no default button on the window")
    #expect(all.allSatisfy { $0.keyEquivalent != "\r" })
    #expect(!w.performKeyEquivalent(with: returnKey(w)), "Return is not taken by anything")
    w.keyDown(with: returnKey(w))
    #expect(c.updateNowPresses == 0)
    // a press that is no mouse event (Accessibility, AppleScript, `performClick`) is not a click
    update.performClick(nil)
    #expect(c.updateNowPresses == 0, "a press with no real click behind it does nothing")
  }

  @Test func checkAgainRetriesPendingRepairBeforeChecking() async throws {
    _ = NSApplication.shared
    let home = NSTemporaryDirectory() + "talos-ua-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: home + "/auto-update", withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: home) }
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: home + "/no-such-folder", old_ref: "main", old_head: String(repeating: "a", count: 40),
      helper_pid: 0, started_at: ISOTime.string(Date().timeIntervalSince1970))
    p.commit = String(repeating: "b", count: 40)
    p.repair = true
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: home + "/auto-update/pending.json"))
    let o = AutoUpdater.Options(talosHome: home, appPath: home + "/Talos.app", appVersion: "1.4.0", keys: [])
    let c = UpdateController()
    var h = AutoUpdater.Hooks(settings: { (true, nil) }, checkout: { nil }, look: { [] }, post: { _ in }, env: { [:] })
    h.onStatus = { s in Task { @MainActor in c.apply(s) } }
    let u = AutoUpdater(options: o, hooks: h)
    #expect(u.needsRepair(), "the updater knows, whatever the controller shows")
    c.orderFront = { _ in }
    c.updater = u
    c.apply(.idle)  // not .failed
    c.probe = { .upToDate("1.4.0") }
    c.checkAgain()
    for _ in 0..<60 {
      if case .failed = c.status { break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    #expect(c.checksStarted == 0, "the repair came first and it still fails, so no check started")
    guard case .failed = c.status else {
      Issue.record("The pending repair failed without informing the owner")
      return
    }
  }
}
