import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

private func pet(
  onScreen: Bool = true, quiet: Bool? = false, mic: Bool = false, feed: Bool = true, state: CompanionState = .idle, both: Bool = false,
  viewing: String? = nil, key: Bool = true, working: Set<String> = []
) -> CompanionBannerPolicy.Pet {
  .init(
    onScreen: onScreen, quiet: quiet, micRunning: mic, feedLive: feed, state: state, replyBanners: both, viewedThread: viewing,
    windowIsKey: key, workingThreads: working)
}

@Suite("Reply bubble line")
struct ReplyLineTests {
  @Test func onlyAMarkFollowedByASpaceIsDropped() {
    #expect(ReplyBubbleContent.firstLine(of: "---\n-5 degrees tonight") == "-5 degrees tonight")
    #expect(ReplyBubbleContent.firstLine(of: "- 5 degrees") == "5 degrees" && ReplyBubbleContent.firstLine(of: "## Title") == "Title")
  }
}

@Suite("Reply delivery: bubble, banner or nothing")
struct ReplyRouteTests {
  let body = "New reply in Work"
  let nav = "/t/work"

  @Test func aReplyInTheThreadYouAreReadingGetsNothingAtAll() {
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(viewing: "work")) == .nothing)
  }

  @Test func aReplyInAnotherThreadIsNotHeldBackByTheThreadYouAreReading() {
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(viewing: "ops")) == .bubble)
  }
}
