import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop

// "Allow Talos to update itself?" with the real AppKit pieces. Runs only with TALOS_GUI_TESTS=1. Nothing is put on the screen and no
// event is posted; the Keychain is a memory double, the record and the clone are real files in a scratch home.

@MainActor
@Suite("Allow updates prompt (real AppKit)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct AllowUpdatesGuiTests {
  struct World {
    let home: String
    let clone: String
    let record: String
    init() throws {
      let raw = TestTemp.base + "talos-allow-" + UUID().uuidString
      try FileManager.default.createDirectory(atPath: raw, withIntermediateDirectories: true)
      home = try TestTemp.real(raw)
      clone = home + "/Library/Application Support/app.talos.desktop/talos"
      record = home + "/Library/Application Support/app.talos.desktop/checkout"
      for f in ["install.sh", "plugins/talos-app-mod/x", "apps/bridge/src/cli.ts"] {
        try FileManager.default.createDirectory(atPath: ((clone + "/" + f) as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try Data("x\n".utf8).write(to: URL(fileURLWithPath: clone + "/" + f))
      }
      try Data((clone + "\n").utf8).write(to: URL(fileURLWithPath: record))
    }
    func recordOther() throws -> String {
      let other = home + "/Library/Application Support/app.talos.desktop/other"
      for f in ["install.sh", "plugins/talos-app-mod/x", "apps/bridge/src/cli.ts"] {
        try FileManager.default.createDirectory(atPath: ((other + "/" + f) as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
        try Data("x\n".utf8).write(to: URL(fileURLWithPath: other + "/" + f))
      }
      try Data((other + "\n").utf8).write(to: URL(fileURLWithPath: record))
      return other
    }
    func remove() { try? FileManager.default.removeItem(atPath: home) }
    var rec: (clone: String, file: String)? { AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: home)) }
  }

  final class Shown { var count = 0; var hidden = 0; var accepted = 0; var tokens: [CloneConfirmCenter.PanelToken] = []; var clock: TimeInterval = 1000 }

  func center(_ w: World, _ acceptance: MemoryCloneAcceptance, _ shown: Shown) -> CloneConfirmCenter {
    let c = CloneConfirmCenter()
    c.acceptance = acceptance
    c.record = { w.rec }
    c.unsafe = { [] }
    c.present = { _, t in shown.count += 1; shown.tokens.append(t) }
    c.now = { shown.clock }
    c.clickDelay = 1
    c.dismiss = { shown.hidden += 1 }
    c.onAccepted = { shown.accepted += 1 }
    return c
  }

  func buttons(_ v: NSView) -> [NSButton] { (v as? NSButton).map { [$0] } ?? [] + v.subviews.flatMap(buttons) }

  func host<V: View>(_ v: V) -> (NSWindow, NSView) {
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 220), styleMask: [.titled], backing: .buffered, defer: true)
    let h = NSHostingView(rootView: v)
    w.contentView = h
    h.layoutSubtreeIfNeeded()
    return (w, h)
  }

  func unaccepted(_ w: World, _ a: MemoryCloneAcceptance) -> String? {
    AgentFolderSetup.unacceptedRecordedClone(record: w.rec, accepted: a.accepted(), unsafe: [])
  }

  // MARK: only a real click

  @Test func aPressThatIsNoRealClickNeverAcceptsAndTheModelAcceptsExactlyWhatWasShown() throws {
    _ = NSApplication.shared
    let w = try World()
    defer { w.remove() }
    let keychain = MemoryCloneAcceptance()
    let shown = Shown()
    let c = center(w, keychain, shown)
    c.request(w.clone)
    let (win, root) = host(AllowUpdatesView(center: c, token: c.activePanel ?? CloneConfirmCenter.PanelToken(clone: c.pending ?? "", shownAt: -1000)))
    let allow = try #require(buttons(root).first { $0.title == "Allow updates" })
    #expect(allow.keyEquivalent.isEmpty && win.defaultButtonCell == nil, "Return does nothing")
    // an Accessibility press, an AppleScript press, a program's call: the action runs with no mouse event behind it
    click(allow)
    click(allow)
    #expect(keychain.accepted() == nil && shown.accepted == 0, "refused")
    #expect(c.pending == w.clone && c.visible)
    // the action a real click reaches
    c.allow(clone: w.clone)
    #expect(keychain.accepted() == w.clone && shown.accepted == 1 && c.pending == nil && !c.visible)
  }

  @Test func theAnswerBindsWhatWasShownAndRefusesAChangedOrUnsafeRecord() throws {
    _ = NSApplication.shared
    let w = try World()
    defer { w.remove() }
    let keychain = MemoryCloneAcceptance()
    let c = center(w, keychain, Shown())
    c.request(w.clone)
    // another caller reuses the old prompt for a clone it did not show
    c.allow(clone: "/home/alex/other")
    #expect(keychain.accepted() == nil && c.failure != nil)
    // the record changes under the open prompt
    try Data("/home/alex/other\n".utf8).write(to: URL(fileURLWithPath: w.record))
    c.allow(clone: w.clone)
    #expect(keychain.accepted() == nil && c.failure != nil)
    // the clone is made loose after it was shown
    try Data((w.clone + "\n").utf8).write(to: URL(fileURLWithPath: w.record))
    chmod(w.clone, 0o777)
    c.allow(clone: w.clone)
    #expect(keychain.accepted() == nil && c.failure != nil, "\(c.failure ?? "nil")")
    // the Keychain refuses: the owner is told, nothing is claimed
    chmod(w.clone, 0o755)
    keychain.failing = true
    c.allow(clone: w.clone)
    #expect(keychain.accepted() == nil && c.failure != nil && c.pending == w.clone)
  }

  // MARK: a visible prompt never changes its clone

  @Test func aSwapWhileShownDismissesTheOldPanelRefusesItsClickAndTheNewPanelIgnoresAnImmediateClick() throws {
    _ = NSApplication.shared
    let w = try World()
    defer { w.remove() }
    let keychain = MemoryCloneAcceptance()
    let shown = Shown()
    let c = center(w, keychain, shown)
    c.request(w.clone)
    let old = try #require(shown.tokens.last)
    shown.clock += 5  // the owner has been looking at it a while
    // the record changes to another clone while the first panel is up, and the watch finds it
    let other = try w.recordOther()
    c.sync(unaccepted: other)
    #expect(shown.hidden >= 1 && shown.count == 2, "the old panel was taken down and a new one made")
    let fresh = try #require(shown.tokens.last)
    #expect(fresh.id != old.id && fresh.clone == other && c.activePanel == fresh)
    // a click that lands on the old panel (it was on screen a moment ago) accepts nothing, for either clone
    c.allow(clone: w.clone, panel: old)
    c.allow(clone: other, panel: old)
    #expect(keychain.accepted() == nil, "the dismissed panel is refused")
    // the new panel ignores a click made the instant it appears
    c.allow(clone: other, panel: fresh)
    #expect(keychain.accepted() == nil && c.pending == other, "ignored inside the settle time")
    // a click on the new panel for the clone the OLD one named is refused too
    shown.clock += 2
    c.allow(clone: w.clone, panel: fresh)
    #expect(keychain.accepted() == nil)
    // after the settle time the new panel works, for exactly its own clone
    c.allow(clone: other, panel: fresh)
    #expect(keychain.accepted() == other && c.pending == nil)
  }

  // MARK: automatic updates off, and a Keychain that cannot answer

  @Test func aKeychainThatCannotBeReadIsNeverAQuestionAndTheOthersAre() throws {
    let w = try World()
    defer { w.remove() }
    let rec = w.rec
    #expect(AllowUpdatesLook.make(record: rec, read: .notFound, unsafe: []) == .ask(clone: w.clone))
    #expect(AllowUpdatesLook.make(record: rec, read: .accepted("/home/alex/other"), unsafe: []) == .ask(clone: w.clone), "another path was accepted")
    #expect(AllowUpdatesLook.make(record: rec, read: .accepted(w.clone), unsafe: []) == .nothing)
    #expect(AllowUpdatesLook.make(record: rec, read: .unreadable(-25308), unsafe: []) == .keychainUnreadable(-25308), "not asked")
    #expect(AllowUpdatesLook.make(record: nil, read: .unreadable(-25308), unsafe: []) == .nothing)
  }
}
