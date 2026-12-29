import Foundation
import Testing

@testable import TalosDesktopCore

// The ledger: what the page holds back for him, what he has taken, and how every held reply ends. Pure, so it runs without
// TALOS_GUI_TESTS. Fictional threads.

private func h(_ t: String, _ s: Int) -> HeldReply { HeldReply(thread: t, seq: s) }

private func inputs(
  _ held: [HeldReply] = [], working: Set<String> = [], key: Bool = true, quiet: Bool = false, can: Bool = true, at mono: TimeInterval = 0
) -> ReplyLedger.Inputs {
  .init(held: held, working: working, windowIsKey: key, quiet: quiet, canDeliver: can, mono: mono)
}

@Suite("Reply ledger: delivery")
struct ReplyLedgerDeliveryTests {
  @Test func aHeldReplyGoesToTheBubbleAndIsAckedWhenItIsShown() {
    var l = ReplyLedger()
    _ = l.update(inputs())
    let fx = l.update(inputs([h("ops", 3)]))
    #expect(fx.deliver == [h("ops", 3)] && fx.ack.isEmpty && fx.banners.isEmpty)
    let shown = l.shown([h("ops", 3)])
    #expect(shown.ack == [h("ops", 3)] && shown.send)
    // the page still lists it until it hears the ack: no second delivery, no second ack
    let again = l.update(inputs([h("ops", 3)]))
    #expect(again.deliver.isEmpty && again.ack.isEmpty)
  }

  @Test func aWaitThatOutlastsTheExpiryPostsTheBannerAndAcksIt() {
    var l = ReplyLedger()
    _ = l.update(inputs())
    _ = l.update(inputs([h("ops", 3)], working: ["ops"], at: 0))
    let fx = l.update(inputs([h("ops", 3)], working: ["ops"], at: ReplyLedger.expiry + 1))
    #expect(fx.banners == [h("ops", 3)] && fx.ack == [h("ops", 3)] && fx.deliver.isEmpty)
    #expect(l.update(inputs([h("ops", 3)], working: ["ops"], at: ReplyLedger.expiry + 2)).banners.isEmpty, "once")
  }

  @Test func theThreadTheOwnerOpensIsForgottenAndNeverDelivered() {
    var l = ReplyLedger()
    _ = l.update(inputs())
    _ = l.update(inputs([h("ops", 3)], working: ["ops"], at: 0))
    #expect(l.update(inputs([], at: 5)).deliver.isEmpty, "the page dropped it")
    #expect(l.update(inputs([], at: 6)).ack.isEmpty)
  }
}

@Suite("Reply ledger: a replaced page")
struct ReplyLedgerPageRestartTests {
  @Test func aReplyNumberedFromOneAgainAfterThePageWasReplacedIsDelivered() {
    var l = ReplyLedger()
    _ = l.update(inputs())
    #expect(l.update(inputs([h("ops", 1)], at: 0)).deliver == [h("ops", 1)])
    _ = l.shown([h("ops", 1)])
    // control: the same number from the same page is the one he already showed
    #expect(l.update(inputs([h("ops", 1)], at: 1)).deliver.isEmpty)
    l.pageRestarted()
    _ = l.update(inputs([], at: 2))  // the new page's first frame: nothing held yet
    #expect(l.update(inputs([h("ops", 1)], at: 3)).deliver == [h("ops", 1)], "the new page's reply 1 is a new reply")
  }
}

@Suite("Reply ledger: when he stops")
struct ReplyLedgerStopTests {
  private func taken(key: Bool = true, quiet: Bool = false) -> ReplyLedger {
    var l = ReplyLedger()
    _ = l.update(inputs())
    _ = l.update(inputs([h("ops", 3), h("work", 4)], working: ["work"], at: 0))  // ops in flight, work waiting
    return l
  }

  @Test func outsideAKeyWindowWhatHeHadTakenBecomesOneBanner() {
    var l = taken()
    let fx = l.update(inputs([h("ops", 3), h("work", 4)], key: false, can: false, at: 1))
    #expect(fx.flag == false)
    #expect(Set(fx.banners) == [h("ops", 3), h("work", 4)] && Set(fx.ack) == Set(fx.banners), "acked in the same message, so no toast too")
  }

  @Test func inQuietHoursThereIsNoBannerAndThePageKeepsThemForItsToast() {
    var l = taken()
    let fx = l.update(inputs([h("ops", 3), h("work", 4)], key: false, quiet: true, can: false, at: 1))
    #expect(fx.flag == false && fx.banners.isEmpty && fx.ack.isEmpty)
  }
}
