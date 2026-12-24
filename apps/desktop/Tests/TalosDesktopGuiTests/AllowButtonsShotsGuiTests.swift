import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosDesktop

// The Allow updates panel and the update window's waiting state, drawn in light and dark appearance. Runs only with TALOS_GUI_TESTS=1.
// Set TALOS_ALLOW_SHOTS_DIR to keep the PNGs somewhere you can open them; otherwise they go to a scratch folder.

@MainActor
@Suite("Allow buttons look (real AppKit)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct AllowButtonsShotsGuiTests {
  @Test func theButtonsAreStillRealClickOnlyAndNotDefault() throws {
    _ = NSApplication.shared
    let c = CloneConfirmCenter()
    c.request("/home/alex/talos")
    let host = NSHostingView(rootView: AllowUpdatesView(center: c, token: c.activePanel ?? CloneConfirmCenter.PanelToken(clone: "/home/alex/talos", shownAt: -1000)))
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 220), styleMask: [.titled], backing: .buffered, defer: true)
    w.contentView = host
    host.layoutSubtreeIfNeeded()
    func all(_ v: NSView) -> [NSButton] { ((v as? NSButton).map { [$0] } ?? []) + v.subviews.flatMap(all) }
    let bs = all(host)
    #expect(Set(bs.map(\.title)) == ["Allow updates", "Not now"])
    #expect(bs.allSatisfy { $0.keyEquivalent.isEmpty } && w.defaultButtonCell == nil)
    #expect(bs.allSatisfy { $0.superview != nil && $0.frame.height >= 44 - 1 }, "pill is at least 44 pt tall")
  }
}
