import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop

// The Talos About window. Runs only with TALOS_GUI_TESTS=1. Screenshots go to TALOS_ALLOW_SHOTS_DIR (else a scratch folder) as about-<state>-<light|dark>.png.

@MainActor
@Suite("About Talos window (real AppKit)", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct AboutWindowGuiTests {
  func controller(_ s: UpdateStatus) -> UpdateController {
    let uc = UpdateController()
    uc.orderFront = { _ in }
    uc.apply(s)
    return uc
  }

  func host(_ v: some View) -> NSView {
    _ = NSApplication.shared
    let h = NSHostingView(rootView: v)
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 420), styleMask: [.titled], backing: .buffered, defer: true)
    w.contentView = h
    h.layoutSubtreeIfNeeded()
    return h
  }
  func buttons(_ v: NSView) -> [NSButton] { ((v as? NSButton).map { [$0] } ?? []) + v.subviews.flatMap(buttons) }

  @Test func theAppHasItsUpdaterBeforeSignInSoCheckForUpdatesCanLook() throws {
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    let model = SupervisorController(store: MemoryStore(), socket: guiTestSocket)
    #expect(!model.configured, "this is the app before sign-in")
    #expect(model.autoUpdater != nil, "the updater is built from the first launch (its timer stays off until Talos is set up)")
  }

  @Test func theButtonStartsExactlyOneCheckAndIsIgnoredWhileOneRuns() {
    let uc = controller(.idle)
    var runs = 0
    uc.checkOverride = { runs += 1; uc.apply(.checking) }
    uc.checkFromAbout()
    uc.checkFromAbout()  // a second press while checking
    #expect(runs == 1 && uc.aboutChecks == 1)
    uc.apply(.upToDate(version: "0.1.7"))
    uc.checkFromAbout()
    #expect(runs == 2, "a new check once the first is over")
    // an update that waits, or a question owed: no check
    uc.apply(.ready(version: "0.1.8"))
    uc.checkFromAbout()
    uc.apply(.needsAllow(version: "0.1.8", clone: "/home/alex/talos"))
    uc.checkFromAbout()
    #expect(runs == 2)
  }

  @Test func allowUpdatesHereFollowsTheSettleRule() {
    let c = CloneConfirmCenter()
    c.clickDelay = 1
    var clock: TimeInterval = 1000
    c.now = { clock }
    c.record = { nil }  // no record: a press that gets past the settle gate says so in `failure`
    let clone = "/home/alex/talos"
    _ = host(AboutView(controller: controller(.needsAllow(version: "0.1.8", clone: clone)), allow: c))
    c.allowFromWindow(clone: clone)
    #expect(c.failure == nil, "a press right after the window showed the folder is ignored")
    c.allowFromWindow(clone: "/home/alex/other")
    clock += 2
    c.allowFromWindow(clone: "/home/alex/other")
    #expect(c.failure == nil, "a folder the window never showed is refused")
    c.allowFromWindow(clone: clone)
    #expect(c.failure != nil, "after the settle time the press reaches the real accept path")
  }

  // MARK: screenshots

  func shotsDir() throws -> String {
    let d = ProcessInfo.processInfo.environment["TALOS_ALLOW_SHOTS_DIR"] ?? (TestTemp.base + "talos-about-shots-" + UUID().uuidString)
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return d
  }

}
