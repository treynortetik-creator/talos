import XCTest
import UserNotifications
@testable import TalosPushCore

/// Approve on a high-risk card's notification (roadmap #2 (c)): the tap that iOS hands the app gets a one-time token the page
/// must spend with the app before it may sign anything. Every other way into the card gets none.
final class ApproveHandoffTests: XCTestCase {
    private let card = "c_01JBF3V7Q8K2M4N6P8R0S2T4V6"
    private var path: String { "/card/\(card)" }
    private let shown = RichPush.Shown(title: "Talos", subtitle: "General", body: "Delete the old builds\nButton: Delete")
    private let defaultId = UNNotificationDefaultActionIdentifier
    private let dismissId = UNNotificationDismissActionIdentifier

    private func userInfo(_ navigate: String? = nil) -> [AnyHashable: Any] {
        ["talos": ["navigate": navigate ?? path, "kind": "card", "card_id": card]]
    }

    private func event(_ id: String, category: String = "TALOS_CARD", navigate: String? = nil, _ h: ApproveHandoff)
        -> [String: String]?
    {
        PushCore.tapEvent(
            identifier: id, defaultIdentifier: defaultId, dismissIdentifier: dismissId, category: category,
            userInfo: userInfo(navigate), shown: shown, approvals: h)
    }

    func testApproveOnACardNotificationCarriesAToken() {
        let h = ApproveHandoff()
        let e = event(PushCore.approveButton.identifier, h)
        XCTAssertEqual(e?["action"], "approve")
        XCTAssertEqual(e?["navigate"], path)
        let token = try? XCTUnwrap(e?["approve"])
        XCTAssertEqual(token?.count, 43)
        XCTAssertNotNil(token.flatMap { Base64URL.decode($0) })
        // what the page gets back is the hash of exactly what the notification displayed
        XCTAssertEqual(h.claim(nonce: token ?? "", cardId: card), RichPush.shownHash(shown.body, subtitle: shown.subtitle, title: shown.title))
    }

    func testAPlainTapOrOpenGetsNoToken() {
        let h = ApproveHandoff()
        XCTAssertEqual(event(defaultId, h), ["action": "open", "navigate": path])
        XCTAssertEqual(event(PushCore.openButton.identifier, h), ["action": "open", "navigate": path])
        XCTAssertNil(event(dismissId, h))
        XCTAssertEqual(h.pendingCount, 0)
    }

    func testApproveOnAnyOtherCategoryOrPathGetsNoToken() {
        let h = ApproveHandoff()
        // the plain category has no Approve, but a relay can put any category on a push: only TALOS_CARD mints
        XCTAssertEqual(event(PushCore.approveButton.identifier, category: "TALOS_OPEN", h), ["action": "approve", "navigate": path])
        XCTAssertEqual(event(PushCore.approveButton.identifier, category: "", h), ["action": "approve", "navigate": path])
        // only a bare card path: a thread, a card path with more after it, a lowercase id
        for p in ["/t/general", "/card/\(card)/x", "/card/\(card)?x=1", "/card/c_01jbf3v7q8k2m4n6p8r0s2t4v6", "/card/"] {
            XCTAssertNil(event(PushCore.approveButton.identifier, navigate: p, h)?["approve"], p)
        }
        XCTAssertEqual(h.pendingCount, 0)
    }

    func testLowRiskQuickApproveIsUnchanged() {
        let h = ApproveHandoff()
        // the low-risk card's Approve is still done in the background by TalosQuickAct (native.act), never handed to the page
        XCTAssertEqual(PushCore.quickAction(identifier: PushCore.approveLowButton.identifier), .approveLow)
        XCTAssertFalse(PushCore.approveLowButton.opensApp)
        XCTAssertNil(event(PushCore.approveLowButton.identifier, category: RichPush.cardLowCategory, h))
        XCTAssertNil(event(PushCore.replyButton.identifier, category: RichPush.replyCategory, h))
        XCTAssertEqual(h.pendingCount, 0)
        // and the high-risk Approve still needs the phone unlocked and still opens the app
        XCTAssertTrue(PushCore.actionOptions(for: PushCore.approveButton).contains(.authenticationRequired))
        XCTAssertTrue(PushCore.actionOptions(for: PushCore.approveButton).contains(.foreground))
    }

    func testATokenIsSpentOnce() {
        let h = ApproveHandoff()
        let token = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown)
        XCTAssertNotNil(token)
        XCTAssertNotNil(h.claim(nonce: token ?? "", cardId: card))
        XCTAssertNil(h.claim(nonce: token ?? "", cardId: card), "a second claim (a re-delivered tap, a retry) gets nothing")
    }

    func testATokenIsForItsOwnCardOnlyAndAWrongCardSpendsIt() {
        let h = ApproveHandoff()
        let token = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown) ?? ""
        XCTAssertNil(h.claim(nonce: token, cardId: "c_01JBF3V7Q8K2M4N6P8R0S2T4ZZ"))
        XCTAssertNil(h.claim(nonce: token, cardId: card))
    }

    func testAMadeUpTokenGetsNothing() {
        let h = ApproveHandoff()
        _ = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown)
        XCTAssertNil(h.claim(nonce: String(repeating: "A", count: 43), cardId: card))
        XCTAssertNil(h.claim(nonce: "", cardId: card))
    }

    func testEveryTapGetsItsOwnToken() {
        let h = ApproveHandoff()
        let a = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown)
        let b = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown)
        XCTAssertNotNil(a)
        XCTAssertNotEqual(a, b)
    }

    func testATokenLapsesAndAClockThatWentBackRefusesIt() {
        var t = Date(timeIntervalSince1970: 1_800_000_000)
        let h = ApproveHandoff(now: { t })
        let late = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown) ?? ""
        t += ApproveHandoff.ttl + 1
        XCTAssertNil(h.claim(nonce: late, cardId: card))
        let back = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown) ?? ""
        t -= 60
        XCTAssertNil(h.claim(nonce: back, cardId: card))
        let fresh = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown) ?? ""
        t += ApproveHandoff.ttl - 1
        XCTAssertNotNil(h.claim(nonce: fresh, cardId: card))
    }

    func testClearForgetsEveryToken() {
        let h = ApproveHandoff()
        let token = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown) ?? ""
        h.clear()
        XCTAssertNil(h.claim(nonce: token, cardId: card))
    }

    func testOnlyAFewTokensAreKept() {
        let h = ApproveHandoff()
        let first = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown) ?? ""
        for _ in 0..<ApproveHandoff.maxPending {
            _ = h.mint(actionIdentifier: PushCore.approveButton.identifier, categoryIdentifier: "TALOS_CARD", path: path, shown: shown)
        }
        XCTAssertEqual(h.pendingCount, ApproveHandoff.maxPending)
        XCTAssertNil(h.claim(nonce: first, cardId: card), "the oldest is dropped first")
    }
}
