import AppKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosDesktop

// Mini Talos delivers thread replies, on real NSPanels. Runs only with TALOS_GUI_TESTS=1 from a logged-in session. Fictional
// threads and text; no test activates the app, posts a real notification, or touches the owner's windows.

extension CompanionController {
  var replyBubbleIsShowing: Bool { replies.isShowing }
}

@MainActor
@Suite("Companion replies delivered by him", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionReplyBubbleGuiTests {
  @Test func aMicThatStartedWhileTheTextWasComingPostsTheBannerBecauseItWasNeverShown() {
    let t = LiveFixture()
    defer { t.done() }
    t.feed(feedFrame(reply: ("general", 1)))
    t.feed(feedFrame(unread: 1, reply: ("general", 2)))
    t.c.envAdjust = { $0.micRunning = true }
    t.replyDone[0](.text("Private reply", truncated: false))
    #expect(!t.c.replyBubbleIsShowing)
    #expect(t.fallbackBanners == ["general:Daily plan"])
  }
}
