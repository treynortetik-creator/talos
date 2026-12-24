import CoreGraphics
import Foundation
import Testing

@testable import TalosDesktopCore

// Mini Talos delivers thread replies: the delivery decision, the bubble's words, the pile-up of several replies, and where Open goes.
// All data here is made up.

private func pet(
  onScreen: Bool = true, quiet: Bool? = false, mic: Bool = false, feed: Bool = true, state: CompanionState = .idle, both: Bool = false,
  viewing: String? = nil, key: Bool = true, working: Set<String> = []
) -> CompanionBannerPolicy.Pet {
  .init(
    onScreen: onScreen, quiet: quiet, micRunning: mic, feedLive: feed, state: state, replyBanners: both, viewedThread: viewing,
    windowIsKey: key, workingThreads: working)
}

@Suite("Reply delivery: bubble, banner or nothing")
struct ReplyRouteTests {
  let body = "New reply in Work"
  let nav = "/t/work"

  @Test func whileHeCanShowItTheReplyGoesToHisBubble() {
    for s in [CompanionState.idle, .done, .asleep] {
      #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(state: s)) == .bubble, "\(s)")
    }
    #expect(ReplyDelivery.route(body: "Answer ready in Work", navigate: nav, pet: pet()) == .bubble)
  }

  @Test func anyOtherConditionKeepsTodaysBanner() {
    let cases: [(String, (inout CompanionBannerPolicy.Pet) -> Void)] = [
      ("hidden, off or snoozed", { $0.onScreen = false }),
      ("quiet", { $0.quiet = true }),
      ("quiet not known yet", { $0.quiet = nil }),
      ("mic", { $0.micRunning = true }),
      ("feed down", { $0.feedLive = false }),
      ("down", { $0.state = .down }),
      ("needs you", { $0.state = .needsYou }),
      ("trouble", { $0.state = .trouble }),
      ("this thread is mid-turn: his Done waits for it", { $0.workingThreads = ["work"] }),
      ("owner wants the banner too", { $0.replyBanners = true }),
    ]
    for (name, change) in cases {
      var p = pet()
      change(&p)
      #expect(ReplyDelivery.route(body: body, navigate: nav, pet: p) == .banner, "\(name)")
    }
  }

  @Test func aReplyInTheThreadYouAreReadingGetsNothingAtAll() {
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(viewing: "work")) == .nothing)
    // not even a banner when he could not have shown it, or when the owner asked for both
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(onScreen: false, viewing: "work")) == .nothing)
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(mic: true, viewing: "work")) == .nothing)
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(both: true, viewing: "work")) == .nothing)
  }

  @Test func aReplyInAnotherThreadIsNotHeldBackByTheThreadYouAreReading() {
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(viewing: "ops")) == .bubble)
    #expect(ReplyDelivery.route(body: body, navigate: nav, pet: pet(viewing: nil)) == .bubble)
  }

  @Test func everyOtherBannerIsUntouchedEvenForTheThreadYouAreReading() {
    for b in ["Needs you in Work", "Talos's Mac session stopped", "Overnight: 3 items", "New activity"] {
      #expect(ReplyDelivery.route(body: b, navigate: nav, pet: pet(viewing: "work")) == .banner, "\(b)")
    }
    #expect(ReplyDelivery.route(body: "New reply in \n" + String(repeating: "x", count: 90), navigate: nav, pet: pet()) == .banner)
  }

}

@Suite("Reply delivery: the words in the bubble")
struct ReplyBubbleTextTests {
  private func one(_ name: String = "Work", id: String = "work", line: String? = nil) -> ReplyBubbleContent {
    var c = ReplyBubbleContent()
    c.add(thread: id, name: name)
    c.line = line
    return c
  }

  @Test func oneReplyHasTheThreadNameInCapsAndItsFirstLine() {
    let c = one(line: "Ticket's in: ISH-5238 is codenamed Tron: Hephaestus…")
    #expect(c.header == "WORK · new reply")
    #expect(c.body == "Ticket's in: ISH-5238 is codenamed Tron: Hephaestus…")
    #expect(c.count == 1)
    #expect(c.spoken == "New reply in Work: Ticket's in: ISH-5238 is codenamed Tron: Hephaestus…")
  }

  @Test func firstLineTakesTheFirstRealLineCleansMarkupAndCutsLongOnes() {
    #expect(ReplyBubbleContent.firstLine(of: "Done.\nThe second line.") == "Done.")
    #expect(ReplyBubbleContent.firstLine(of: "\n\n  Hello there  \nmore") == "Hello there")
    #expect(ReplyBubbleContent.firstLine(of: "## Plan for **today**\n- one") == "Plan for today")
    #expect(ReplyBubbleContent.firstLine(of: "---\n> `code` first") == "code first")
    #expect(ReplyBubbleContent.firstLine(of: "a   b \t c") == "a b c")
    #expect(ReplyBubbleContent.firstLine(of: "") == nil)
    #expect(ReplyBubbleContent.firstLine(of: "  \n \n") == nil)
    let long = String(repeating: "word ", count: 40)
    let cut = try! #require(ReplyBubbleContent.firstLine(of: long))
    #expect(cut.hasSuffix("…") && cut.count <= ReplyBubbleContent.maxLine + 1)
    #expect(!cut.dropLast().hasSuffix(" "), "no space before the dots")
    let exact = String(repeating: "x", count: ReplyBubbleContent.maxLine)
    #expect(ReplyBubbleContent.firstLine(of: exact) == exact, "a line that fits is left alone")
  }

}

@Suite("Reply delivery: Open, Later and how long it stays")
struct ReplyBubbleTargetTests {
  @Test func openGoesToTheThreadOfASingleReply() {
    var c = ReplyBubbleContent()
    c.add(thread: "work", name: "Work")
    #expect(c.openPath == "/t/work")
  }

}

@Suite("Reply delivery: words that must stay a push phrase")
struct ReplyWordsTests {

  @Test func theBannerBodyIsAlwaysAPushPhraseOrNewActivity() {
    let flood = "e" + String(repeating: "\u{0301}", count: 200)
    for name in ["Work", flood, String(repeating: "👨‍👩‍👧‍👦", count: 30), "x\ny", ""] {
      let n = NotificationPolicy.replyBanner(agent: "Talos", thread: name, id: "work")
      #expect(NotificationPolicy.isPushPhrase(n.body), "\(n.body.utf16.count)")
    }
    #expect(NotificationPolicy.replyBanner(agent: "Talos", thread: "Work", id: "work").body == "New reply in Work")
  }

}
