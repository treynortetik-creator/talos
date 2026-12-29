import AppKit
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosDesktop
import TalosTestSupport

@MainActor
@Suite("ReviewD5 compose", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct ReviewD5ComposeTests {
  func find<T: NSView>(_ root: NSView, _ t: T.Type) -> [T] {
    (root as? T).map { [$0] } ?? [] + root.subviews.flatMap { find($0, t) }
  }

  /// The pieces of the panel, read without putting it on screen (the panel is built and filled by `rig`).
  func windowlessPanelParts() throws -> (popup: NSPopUpButton, text: NSTextView) {
    let root = try #require(QuickCompose.shared.panelForTest?.contentView)
    let popup = try #require(find(root, NSPopUpButton.self).first)
    let scroll = try #require(find(root, NSScrollView.self).first)
    return (popup, try #require(scroll.documentView as? NSTextView))
  }

  /// attach.ts sends "A thread" for every agent-made thread under the DEFAULT `show_thread_names: fixed_only`, so equal
  /// names are the normal case. `addItems(withTitles:)` keeps one item per title, so the popup's indexes stop matching
  /// `shown` and the owner picks one thread and Send uses another. The page here is a real web view that records what it is
  /// handed, so the thread that comes out is the thread Send chose.
  @Test func equalThreadNamesKeepOneRowPerThreadAndSendUsesTheRowPicked() async throws {
    cannotTakeTheKeyboard()
    let s = QuickComposeSendGuiTests()
    let r = try await s.rig(
      page: QuickComposeSendGuiTests.page(receiver: "return true"),
      threads: [("general", "General"), ("t_agent1", "A thread"), ("work", "Work"), ("t_agent2", "A thread")])
    defer { s.cleanUp(r) }
    let p = try windowlessPanelParts()
    for id in ["t_agent2", "t_agent1"] {
      let row = try #require(p.popup.itemArray.firstIndex { ($0.representedObject as? String) == id })
      p.popup.selectItem(at: row)
      p.text.string = "for \(id)"
      await s.send()
    }
    #expect(
      try await r.received() == [
        ["type": "compose", "thread_id": "t_agent2", "text": "for t_agent2"],
        ["type": "compose", "thread_id": "t_agent1", "text": "for t_agent1"],
      ], "each message went to the row that was picked, though two rows share a name")
  }
}
