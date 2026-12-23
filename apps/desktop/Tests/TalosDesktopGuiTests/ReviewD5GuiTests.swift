import AppKit
import Carbon.HIToolbox
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosDesktop
import TalosTestSupport

/// Regression tests for the quick-compose panel, through the real panel and real Carbon. Needs TALOS_GUI_TESTS=1.
/// The two Send tests keep the panel off screen and send to a real web view whose page records what it is handed
/// (QuickComposeSendGuiTests). The layout test below them still puts the panel on screen for a moment, without activating the
/// app, and the hotkey tests register real Carbon hot keys.
@MainActor
@Suite("ReviewD5 compose", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct ReviewD5ComposeTests {
  func find<T: NSView>(_ root: NSView, _ t: T.Type) -> [T] {
    (root as? T).map { [$0] } ?? [] + root.subviews.flatMap { find($0, t) }
  }

  func thread(_ id: String, _ name: String) -> [String: Any] { ["id": id, "name": name] }

  /// Through the strict decoder, as a page would send them.
  func threads(_ items: [[String: Any]]) throws -> WebToNative {
    try #require(WebToNative.decode(["type": "threads", "items": items]))
  }

  func signIn(_ list: [[String: Any]]) throws {
    _ = NSApplication.shared
    QuickCompose.shared.hasServerForTest = true  // the page is played by hand: no address is set
    UserDefaults.standard.removeObject(forKey: QuickCompose.lastThreadKey)
    WebController.shared.nativeMessage(.ready(signedIn: true, features: []))
    WebController.shared.nativeMessage(try threads(list))
  }

  func cleanUp() {
    QuickCompose.shared.hasServerForTest = nil
    UserDefaults.standard.removeObject(forKey: QuickCompose.lastThreadKey)
    if let none = try? threads([]) { WebController.shared.nativeMessage(none) }
    WebController.shared.nativeMessage(.ready(signedIn: false, features: []))
  }

  func panelParts() throws -> (root: NSView, popup: NSPopUpButton, text: NSTextView, send: NSButton) {
    let root = try #require(QuickCompose.shared.contentViewForTest())
    let popup = try #require(find(root, NSPopUpButton.self).first)
    let scroll = try #require(find(root, NSScrollView.self).first)
    let text = try #require(scroll.documentView as? NSTextView)
    let send = try #require(find(root, NSButton.self).first { $0.title == "Send" })
    return (root, popup, text, send)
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
    #expect(p.popup.numberOfItems == 4, "one row per thread")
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

/// Another process holding the combination, which is what "taken by another app" means. The builder's conflict test holds
/// it in the same process, the one case Carbon reports with options 0.
@MainActor
@Suite("ReviewD5 hotkey conflict", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct ReviewD5HotkeyConflictTests {
  static let helper = """
    #include <Carbon/Carbon.h>
    #include <stdio.h>
    #include <unistd.h>
    int main(void) { EventHotKeyRef r = 0; EventHotKeyID id = {'TSTK', 1};
      OSStatus s = RegisterEventHotKey(109, cmdKey|shiftKey|optionKey|controlKey, id, GetApplicationEventTarget(), 1, &r);
      printf("%d\\n", (int)s); fflush(stdout); sleep(20); return 0; }
    """

}
