import AppKit
import Foundation
import Testing
import WebKit
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop

// C-LIVE (DESKTOP-COMPANION-SPEC 11.4) on real NSPanels, real NSEvent monitors and one real page. Runs only with
// TALOS_GUI_TESTS=1 from a logged-in session. No test activates the app, plays a sound, or touches the owner's windows.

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
final class LiveFixture {
  let fx: CompanionFixture
  var paths: [String] = []
  var terminals = 0
  var replyRequests: [String] = []
  var replyDone: [@MainActor (LastReplyTracker.Outcome) -> Void] = []
  var cancels = 0
  /// The banners he fell back to posting himself: (thread id, thread name).
  var fallbackBanners: [String] = []
  /// Every value of the flag he told the page (the page's jump banner stands down while it is true).
  var flags: [Bool] = []
  /// What he said he showed with each flag message (the page drops those from its held list).
  var acks: [[HeldReply]] = []
  var c: CompanionController { fx.controller }

  init(enabled: Bool = true) {
    _ = NSApplication.shared
    fx = CompanionFixture(enabled: enabled)
    c.host.openPath = { [unowned self] in self.paths.append($0) }
    c.host.showTerminal = { [unowned self] in self.terminals += 1 }
    c.host.requestReply = { [unowned self] thread, done in
      self.replyRequests.append(thread)
      self.replyDone.append(done)
    }
    c.host.cancelReply = { [unowned self] in self.cancels += 1 }
    c.host.postReplyBanner = { [unowned self] id, name in self.fallbackBanners.append("\(id):\(name)") }
    c.host.setRepliesFlag = { [unowned self] on, shown, _ in
      self.flags.append(on)
      self.acks.append(shown)
    }
    fx.inputs.threads = [
      CompanionThreadRef(id: "general", name: "Daily plan"), CompanionThreadRef(id: "a1", name: "A thread"),
      CompanionThreadRef(id: "a2", name: "A thread"),
    ]
    fx.inputs.pageStatus = .ready
    feed(feedFrame())
  }

  func feed(_ f: CompanionFeed?) {
    fx.inputs.feed = f
    fx.inputs.pageStatus = f == nil ? .down : .ready
    fx.advance(0.5)
  }

  func done() { fx.done() }

  func openTray() {
    fx.controller.hoverForTest(true)
    fx.spin(0.3)
    if let button = fx.controller.controlsViewForTest?.statusButton { click(button) }
  }
}

@MainActor
@Suite("Companion LIVE panels", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionLiveGuiTests {
  @Test func theTrayAndTheReplyCardStayOutOfCapturesAndSharesWhenOpened() throws {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame(unread: 1, reply: ("general", 2)))
    t.c.showTray()
    let tray = try #require(t.c.trayPanelForTest)
    #expect(t.c.trayIsShowing && tray.sharingType == .none, "the tray lists thread names")
    t.c.openReplyCard(thread: "general")
    let card = try #require(t.c.cardPanelForTest)
    #expect(t.c.cardIsShowing && card.sharingType == .none, "the reply card shows reply text")
    #expect(try #require(t.c.spritePanelForTest).sharingType == .readOnly, "opening them leaves the character as he was")
    // every panel that exists now, by the controller's own list: exactly one is shared
    #expect(t.c.panels.filter { $0.sharingType != .none }.map { $0 === t.c.spritePanelForTest } == [true])
    // what the window server itself reports (kCGWindowSharingState: 0 none, 1 read only), not just the property we set
    let info = (CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]]) ?? []
    func state(_ p: NSPanel) -> Int? { info.first { ($0[kCGWindowNumber as String] as? Int) == p.windowNumber }?[kCGWindowSharingState as String] as? Int }
    #expect(state(try #require(t.c.spritePanelForTest)) == 1, "the window server lists the character as read-only")
    #expect(state(tray) == 0 && state(card) == 0, "and the tray and the card as not shared")
  }

  @Test func theStatusButtonOpensTheTrayAndARowOpensItsThreadByIdEvenWithEqualNames() {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame(rows: [["thread_id": "a1", "state": "working"], ["thread_id": "a2", "state": "ready"]]))
    t.openTray()
    #expect(t.c.trayIsShowing)
    #expect(t.c.outsideMonitorCount == 2, "a global and a local monitor, only while it is open")
    let v = try! #require(t.c.trayViewForTest)
    #expect(v.rowViews.map { $0.row.title } == ["A thread", "A thread 2"])
    v.rowViews[1].onClick?(v.rowViews[1].row)
    #expect(t.paths == ["/t/a2"], "the id acts, not the name")
    #expect(!t.c.trayIsShowing)
    #expect(t.c.outsideMonitorCount == 0, "the monitors are gone with the tray")
  }

  @Test func aNewReplyBubbleOpensTheReplyCardAndTheTextStaysInTheViewOnly() throws {
    let t = LiveFixture()
    defer { t.done() }
    t.fx.defaults.set(false, forKey: CompanionController.Key.replyBubbles)  // the plain bubble: today's behaviour
    t.feed(feedFrame(reply: ("general", 1)))
    t.feed(feedFrame(unread: 1, reply: ("general", 2)))
    #expect(t.c.bubbleIsShowing)
    #expect(t.c.currentBubbleForTest == .newReply(thread: "Daily plan", id: "general"))
    t.c.bubbleViewForTest?.onClick?()
    #expect(t.c.cardIsShowing)
    #expect(t.replyRequests == ["general"], "asked of the page, on the click, for that thread")
    #expect(t.c.cardViewForTest?.textField.stringValue == "Fetching the reply…")
    t.replyDone[0](.text("It is done.\u{202E}", truncated: true))
    #expect(t.c.cardViewForTest?.textField.stringValue == "It is done.…")
    #expect(t.c.cardViewForTest?.shownText == "It is done.…")
    t.c.hideCard()
    #expect(t.c.cardViewForTest?.textField.stringValue == "", "cleared on close")
    #expect(t.cancels == 1)
    #expect(t.c.outsideMonitorCount == 0)
  }

  @Test func signOutOrAStaleFeedClosesTheCard() {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame())
    t.c.openReplyCard(thread: "general")
    #expect(t.c.cardIsShowing)
    t.feed(nil)
    #expect(!t.c.cardIsShowing)
    #expect(t.c.cardViewForTest?.textField.stringValue == "")
  }

  @Test func theReplyBannerIsDroppedOnlyWhileHeCanShowIt() {
    let t = LiveFixture()
    defer { t.done() }
    #expect(t.c.dropsReplyBanner(body: "New reply in Daily plan"))
    #expect(!t.c.dropsReplyBanner(body: "Needs you in Daily plan"), "other banners are untouched")
    t.c.envAdjust = { $0.micRunning = true }
    #expect(!t.c.dropsReplyBanner(body: "New reply in Daily plan"), "a mic is running: he holds bubbles, so the banner stays")
    t.c.envAdjust = nil
    t.feed(nil)
    #expect(!t.c.dropsReplyBanner(body: "New reply in Daily plan"), "no feed")
    t.feed(feedFrame())
    t.fx.defaults.set(true, forKey: CompanionController.Key.replyBanners)
    #expect(!t.c.dropsReplyBanner(body: "New reply in Daily plan"), "the owner asked for both")
    t.fx.defaults.set(false, forKey: CompanionController.Key.replyBanners)
    t.fx.turnOff()
    #expect(!t.c.dropsReplyBanner(body: "New reply in Daily plan"), "off: today's banner")
  }

}
