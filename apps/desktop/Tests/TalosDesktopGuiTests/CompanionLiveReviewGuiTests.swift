import AppKit
import Combine
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop

// C-LIVE review round on real panels and real events. Runs only with TALOS_GUI_TESTS=1 from a logged-in session.

private func feedFrame(
  busy: Bool = false, needs: Int = 0, unread: Int = 0, failed: Int = 0, rows: [[String: Any]] = [], reply: (String, Int)? = nil
) -> CompanionFeed {
  let o: [String: Any] = [
    "type": "companion_state", "link": "online", "mac_online": true, "busy": busy, "needs": needs, "working": 0, "queued": 0,
    "on_call": 0, "unread": unread, "failed": failed, "rows": rows,
    "last_reply": reply.map { ["thread_id": $0.0, "seq": $0.1] as [String: Any] } ?? NSNull(),
  ]
  guard case .companionState(let f)? = WebToNative.decode(o) else { fatalError("the test frame must decode") }
  return f
}

@MainActor
@Suite("Companion LIVE review panels", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionLiveReviewGuiTests {
  private func mouse(_ type: NSEvent.EventType, at p: NSPoint, in panel: NSPanel) -> NSEvent {
    NSEvent.mouseEvent(
      with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber,
      context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
  }

  @Test func aRenderBetweenMouseDownAndMouseUpDoesNotLoseTheRowClick() throws {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame(rows: [["thread_id": "a1", "state": "working"], ["thread_id": "a2", "state": "ready"]]))
    t.openTray()
    let panel = try #require(t.c.trayPanelForTest)
    let v = try #require(t.c.trayViewForTest)
    let before = v.rowViews.map { ObjectIdentifier($0) }
    let row = v.rowViews[1]
    let p = row.convert(NSPoint(x: 30, y: 16), to: nil)
    panel.sendEvent(mouse(.leftMouseDown, at: p, in: panel))
    t.fx.advance(2.5)  // the 2 s timer, or a feed frame, renders while the button is held
    t.fx.advance(0.5)
    #expect(v.rowViews.map { ObjectIdentifier($0) } == before, "an unchanged list is not rebuilt")
    panel.sendEvent(mouse(.leftMouseUp, at: p, in: panel))
    #expect(t.paths == ["/t/a2"], "the click lands on the row it began on")
  }

  @Test func openInTalosOnTheCardOpensTheRepliesThreadFromEveryCardState() {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame())
    for outcome in [LastReplyTracker.Outcome.text("Hello", truncated: false), .empty, .timedOut, .unavailable] {
      t.paths = []
      t.c.openReplyCard(thread: "a1")
      t.replyDone.last?(outcome)
      t.c.cardViewForTest?.onOpenTalos?()
      #expect(t.paths == ["/t/a1"])
      #expect(t.fx.opened == 0, "never the page it was last on")
    }
  }

}
