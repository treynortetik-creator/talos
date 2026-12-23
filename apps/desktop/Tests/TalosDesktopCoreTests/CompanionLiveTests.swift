import Foundation
import Testing

@testable import TalosDesktopCore

/// C-LIVE (DESKTOP-COMPANION-SPEC 11.4): the feed reaches him. Frames go through the real `WebToNative.decode`, so a field the
/// Swift decoder would refuse can't hide behind a hand-built `CompanionFeed`.
private func frame(
  link: String = "online", busy: Bool = false, needs: Int = 0, working: Int = 0, queued: Int = 0, unread: Int = 0, failed: Int = 0,
  rows: [[String: Any]] = [], reply: (String, Int)? = nil
) -> CompanionFeed {
  let o: [String: Any] = [
    "type": "companion_state", "link": link, "mac_online": true, "busy": busy, "needs": needs, "working": working, "queued": queued,
    "on_call": 0, "unread": unread, "failed": failed, "rows": rows,
    "last_reply": reply.map { ["thread_id": $0.0, "seq": $0.1] as [String: Any] } ?? NSNull(),
  ]
  guard case .companionState(let f)? = WebToNative.decode(o) else { fatalError("the test frame must decode") }
  return f
}

private let threads = [
  CompanionThreadRef(id: "general", name: "Daily plan"), CompanionThreadRef(id: "ops", name: "Ops"),
  CompanionThreadRef(id: "a1", name: "A thread"), CompanionThreadRef(id: "a2", name: "A thread"),
]

private extension Rig {
  mutating func feed(_ f: CompanionFeed?) {
    inputs.feed = f
    inputs.pageStatus = f == nil ? .down : .ready
    inputs.threads = threads
  }
}

@Suite("Companion LIVE: Trouble")
struct CompanionTroubleTests {

}

@Suite("Companion LIVE: Done")
struct CompanionDoneTests {
  @Test func aNewReplyHopsOnceWithTheThreadNameAndHoldsThreeSeconds() {
    var r = Rig()
    r.feed(frame(reply: ("general", 10)))
    r.tick()  // baseline holds seq 10: no Done for a reply that was already there
    #expect(r.bubbles.isEmpty)
    r.feed(frame(unread: 1, reply: ("general", 11)))
    let o = r.tick(1)
    #expect(o.state == .done)
    #expect(o.animation?.clip == "jumping")
    #expect(o.bubble?.bubble.text == "New reply in Daily plan")
    #expect(o.bubble?.bubble.threadId == "general")
    #expect(o.word == "Reply waiting")
    #expect(r.advance(2).state == .done)
    let after = r.advance(2)
    #expect(after.state == .idle)
    #expect(after.dot, "a dot while unread > 0")
    r.feed(frame(unread: 0, reply: ("general", 11)))
    #expect(!r.tick(1).dot)
  }

}

@Suite("Companion LIVE: Needs you and Working from the feed")
struct CompanionFeedStateTests {
  @Test func needsComesFromTheFeedWithTheThreadNameInTheBubble() {
    var r = Rig()
    r.tick()
    r.inputs.needs = 0
    r.feed(frame(needs: 2, rows: [["thread_id": "general", "state": "needs_you"]]))
    let o = r.tick(1)
    #expect(o.state == .needsYou)
    #expect(o.word == "Needs you · 2")
    #expect(o.bubble?.bubble.text == "Needs you in Daily plan")
    #expect(o.bubble?.bubble.threadId == "general")
  }

}

@Suite("Companion LIVE: priority, clamps and the quiet window")
struct CompanionLivePriorityTests {

  @Test func theQuietWindowKeepsHimAnimatedButSilentAndMorningCountsTheRepliesAndFailures() {
    var r = Rig()
    r.inputs.quiet = true
    r.feed(frame())
    r.tick()
    r.feed(frame(unread: 1, reply: ("ops", 1)))
    let o = r.tick(1)
    #expect(o.state == .done && o.rest == .holdLast("jumping"), "the Done look, not a statue")
    #expect(o.animation?.clip == "jumping", "Done plays its clip in quiet hours as it does by day")
    #expect(o.bubble == nil, "but no bubble")
    #expect(o.dot, "a still dot: something was collected")
    r.feed(frame(unread: 1, failed: 1, reply: ("ops", 1)))
    r.tick(1)
    r.wall += 24 * 3600  // the next morning: turning on was the first day's greeting
    r.advance(30)
    r.inputs.quiet = false
    r.log.removeAll()
    r.advance(1)
    #expect(r.bubbles.contains("Overnight: 2 items"))
    #expect(r.anims.contains("waving"))
  }

}

@Suite("Companion LIVE: phrases are closed and hostile names stay one clean line")
struct CompanionLivePhraseTests {

}

@Suite("Companion LIVE: the status list")
struct CompanionTrayTests {
  private func inputs(_ f: CompanionFeed?, page: CompanionPageStatus = .ready, session: CompanionSession = .running(busy: false)) -> CompanionInputs {
    var i = CompanionInputs()
    i.pageStatus = page
    i.feed = f
    i.threads = threads
    i.session = session
    return i
  }

}

@Suite("Companion LIVE: reply banners")
struct CompanionBannerTests {

}

@Suite("Companion LIVE: placement")
struct CompanionCardPlacementTests {
  let v = CGRect(x: 0, y: 0, width: 1280, height: 800)
  let sprite = CGRect(x: 1160, y: 8, width: 96, height: 104)

}
