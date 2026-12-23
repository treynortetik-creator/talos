import AppKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop

// Mini Talos delivers thread replies, on real NSPanels. Runs only with TALOS_GUI_TESTS=1 from a logged-in session. Fictional
// threads and text; no test activates the app, posts a real notification, or touches the owner's windows.

private func feedFrame(
  needs: Int = 0, unread: Int = 0, rows: [[String: Any]] = [], reply: (String, Int)? = nil, held: [(String, Int)] = [],
  viewing: String? = nil
) -> CompanionFeed {
  let o: [String: Any] = [
    "type": "companion_state", "link": "online", "mac_online": true, "busy": false, "needs": needs, "working": 0, "queued": 0,
    "on_call": 0, "unread": unread, "failed": 0, "rows": rows,
    "last_reply": reply.map { ["thread_id": $0.0, "seq": $0.1] as [String: Any] } ?? NSNull(),
    "viewing": viewing.map { $0 as Any } ?? NSNull(), "held": held.map { ["thread_id": $0.0, "seq": $0.1] as [String: Any] },
  ]
  guard case .companionState(let f)? = WebToNative.decode(o) else { fatalError("the test frame must decode") }
  return f
}

@MainActor
private final class Banners {
  var seen: [NativeNotice] = []
  init() {
    Notifier.shared.resetRateLimitForTest()
    Notifier.shared.observer = { [unowned self] in seen.append($0) }
  }
  func close() {
    Notifier.shared.observer = nil
    Notifier.shared.resetRateLimitForTest()
  }
}

extension CompanionController {
  var replyBubbleIsShowing: Bool { replies.isShowing }
  var replyBubbleViewForTest: CompanionReplyBubbleView? { replies.view }
  var replyBubblePanelForTest: NSPanel? { replies.panel }
  var repliesFlagIsOn: Bool { replies.flagOn }
}

@MainActor
@Suite("Companion replies delivered by him", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionReplyBubbleGuiTests {
  /// A reply in `general` ("Daily plan") the way the page's feed reports it.
  private func reply(_ t: LiveFixture, _ thread: String = "general", seq: Int = 2) {
    t.feed(feedFrame(reply: (thread, seq - 1)))
    t.feed(feedFrame(unread: 1, reply: (thread, seq)))
  }

  /// The page holds a reply for him (the flag is on) and says so in its feed.
  private func held(_ t: LiveFixture, _ thread: String = "general", seq: Int = 5) {
    t.feed(feedFrame(unread: 1, held: [(thread, seq)]))
  }

  private func replyText(_ t: LiveFixture, _ text: String = "Ticket's in: ISH-5238 is codenamed Tron: Hephaestus and more words that go on and on", at i: Int = 0) {
    t.replyDone[i](.text(text, truncated: false))
  }

  @Test func aReplyComesInHisBubbleWithTheThreadTheFirstLineAndOpenAndLater() throws {
    let t = LiveFixture()
    defer { t.done() }
    reply(t)
    #expect(t.replyRequests == ["general"], "the page is asked for the reply text")
    #expect(!t.c.replyBubbleIsShowing, "not shown until the text is here")
    replyText(t)
    #expect(t.c.replyBubbleIsShowing)
    #expect(!t.c.bubbleIsShowing, "instead of the plain one-line bubble")
    let v = try #require(t.c.replyBubbleViewForTest)
    #expect(v.headerField.stringValue == "DAILY PLAN · new reply")
    #expect(v.bodyField.stringValue.hasPrefix("Ticket's in: ISH-5238"))
    #expect(v.openButton.accessibilityLabel() == "Open" && v.laterButton.accessibilityLabel() == "Later")
    let panel = try #require(t.c.replyBubblePanelForTest)
    #expect(panel.sharingType == .none, "it holds message text: out of captures and shares")
    #expect(v.laterButton.frame.maxY < panel.frame.height && v.openButton.frame.maxX <= v.laterButton.frame.minX + 0.5, "both buttons fit inside")
    #expect(panel.frame.height > 70 && panel.frame.height < 140 && panel.frame.width == CompanionPlacement.replyBubbleWidth)
    #expect(t.fallbackBanners.isEmpty)
  }

  @Test func openJumpsToTheThreadAndClosesIt() {
    let t = LiveFixture()
    defer { t.done() }
    reply(t)
    replyText(t)
    t.c.replyBubbleViewForTest?.onOpen?()
    #expect(t.paths == ["/t/general"])
    #expect(!t.c.replyBubbleIsShowing)
    #expect(t.c.replyBubbleViewForTest?.bodyField.stringValue == "", "the text does not outlive the bubble")
  }

  @Test func theReplyTextFailingStillDeliversTheReply() {
    let t = LiveFixture()
    defer { t.done() }
    for (i, outcome) in [LastReplyTracker.Outcome.timedOut, .unavailable, .empty, .superseded].enumerated() {
      reply(t, seq: 2 + 2 * i)
      t.replyDone.last?(outcome)
      #expect(t.c.replyBubbleIsShowing, "\(outcome)")
      #expect(t.c.replyBubbleViewForTest?.headerField.stringValue == "DAILY PLAN · new reply")
      #expect(t.c.replyBubbleViewForTest?.bodyField.stringValue == "Open to read it.")
      t.c.replyBubbleViewForTest?.onLater?()
      t.fx.advance(70)  // past the minute between bubbles for one thread
    }
  }

  @Test func withTheToggleOffItIsTheOldPlainBubble() {
    let t = LiveFixture()
    defer { t.done() }
    t.fx.defaults.set(false, forKey: CompanionController.Key.replyBubbles)
    reply(t)
    #expect(t.c.bubbleIsShowing && t.c.currentBubbleForTest == .newReply(thread: "Daily plan", id: "general"))
    #expect(!t.c.replyBubbleIsShowing && t.replyRequests.isEmpty)
  }

  @Test func theQuietWindowTakesItDownAndAddsNoBanner() {
    let t = LiveFixture()
    defer { t.done() }
    reply(t)
    replyText(t)
    t.fx.inputs.quiet = true
    t.fx.advance(0.5)
    #expect(!t.c.replyBubbleIsShowing)
    #expect(t.fallbackBanners.isEmpty, "quiet hours had no banner before, and have none now")
  }

  @Test func aMicThatStartedWhileTheTextWasComingPostsTheBannerBecauseItWasNeverShown() {
    let t = LiveFixture()
    defer { t.done() }
    reply(t)
    t.c.envAdjust = { $0.micRunning = true }
    replyText(t)
    #expect(!t.c.replyBubbleIsShowing)
    #expect(t.fallbackBanners == ["general:Daily plan"])
  }

  // MARK: the page holds replies for him (the window is in use)

  @Test func aHeldReplyComesInHisBubbleAndIsAckedOnceItIsShown() throws {
    let t = LiveFixture()
    defer { t.done() }
    t.fx.inputs.windowIsKey = true
    held(t, "general", seq: 5)
    #expect(t.replyRequests == ["general"], "the first line is asked of the page")
    #expect(t.acks.allSatisfy { $0.isEmpty }, "not shown yet, so not acked")
    replyText(t)
    #expect(t.c.replyBubbleIsShowing)
    #expect(t.c.replyBubbleViewForTest?.headerField.stringValue == "DAILY PLAN · new reply")
    #expect(t.acks.last == [HeldReply(thread: "general", seq: 5)], "the page may now forget it")
    t.feed(feedFrame(unread: 1, held: [("general", 5)]))  // the page has not heard yet
    #expect(t.replyRequests.count == 1, "and he does not take it twice")
    t.c.replyBubbleViewForTest?.onOpen?()
    #expect(t.paths == ["/t/general"])
  }

  @Test func aHeldReplyThatWaitedPastItsExpiryIsPostedAsABannerAndAcked() {
    let t = LiveFixture()
    defer { t.done() }
    t.fx.inputs.windowIsKey = true
    let working: [[String: Any]] = [["thread_id": "general", "state": "working"]]
    t.feed(feedFrame(rows: working, held: [("general", 5)]))
    t.fx.advance(ReplyLedger.expiry + 5)
    t.feed(feedFrame(rows: working, held: [("general", 5)]))
    #expect(t.fallbackBanners == ["general:Daily plan"])
    #expect(t.acks.last == [HeldReply(thread: "general", seq: 5)], "acked in the same breath, so the page does not toast it too")
  }

  @Test func whenHeStopsOutsideAKeyWindowItBecomesOneBannerAndOneAck() {
    let t = LiveFixture()
    defer { t.done() }
    t.fx.inputs.windowIsKey = false
    held(t)
    t.c.envAdjust = { $0.micRunning = true }
    t.fx.advance(0.5)
    #expect(t.fallbackBanners == ["general:Daily plan"])
    #expect(t.acks.last == [HeldReply(thread: "general", seq: 5)])
    #expect(t.flags.last == false)
  }

  // MARK: the flag that makes the page's jump banner stand down

  // MARK: hover follows the pointer

  // MARK: the page's banner, end to end through the app's own notify route

  private func notify(_ t: LiveFixture, body: String = "New reply in Daily plan", navigate: String = "/t/general") {
    StatusCoordinator().webNotify(title: "Talos", body: body, navigate: navigate, tag: "thread:general", companion: t.c)
  }

  @Test func snoozedHiddenOrOffThePlainBannerIsPosted() {
    let t = LiveFixture()
    let b = Banners()
    defer { b.close(); t.done() }
    t.c.snooze()
    notify(t)
    #expect(b.seen.map(\.body) == ["New reply in Daily plan"])
    b.seen = []
    Notifier.shared.resetRateLimitForTest()
    t.c.endSnooze()
    t.c.hide()
    notify(t)
    #expect(b.seen.map(\.navigate) == ["/t/general"])
  }

  @Test func theThreadOnScreenInAKeyWindowGetsNeitherBanner() {
    let t = LiveFixture()
    let b = Banners()
    defer { b.close(); t.done() }
    t.fx.inputs.viewedThread = "general"
    t.fx.inputs.windowIsKey = true
    t.c.envAdjust = { $0.micRunning = true }  // so the banner would otherwise have been posted
    notify(t)
    #expect(b.seen.isEmpty)
  }

  @Test func theOwnerWhoWantsBothGetsTheBannerAndTheBubble() {
    let t = LiveFixture()
    let b = Banners()
    defer { b.close(); t.done() }
    t.fx.defaults.set(true, forKey: CompanionController.Key.replyBanners)
    notify(t)
    #expect(b.seen.count == 1)
    reply(t)
    replyText(t)
    #expect(t.c.replyBubbleIsShowing)
  }

}
