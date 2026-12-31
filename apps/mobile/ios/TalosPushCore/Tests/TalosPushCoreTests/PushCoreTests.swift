import XCTest
import UserNotifications
@testable import TalosPushCore

final class PushCoreTests: XCTestCase {
    private func info(_ navigate: Any?) -> [AnyHashable: Any] { ["talos": ["navigate": navigate as Any]] }

    func testFixedPhraseNeverFollowsTheRemainingMac() {
        let both = PushCore.Pairings(keyIds: ["a", "b"]), left = PushCore.Pairings(keyIds: ["a"], removedOne: true)
        var tap = info("/t/general")
        XCTAssertNil(PushCore.source(userInfo: tap, paired: left))
        XCTAssertEqual(PushCore.source(userInfo: tap, paired: .init(keyIds: ["a"])), "a") // one Mac, an older server
        XCTAssertNil(PushCore.pathAfterChoice(tap))
        XCTAssertEqual(PushCore.pathAfterChoice(info("/open/r_AbCdEfGhIjKlMnOp")), "/open/r_AbCdEfGhIjKlMnOp")
        tap["talos_route"] = PushCore.routeMark(forKeyId: "b")
        XCTAssertEqual(PushCore.source(userInfo: tap, paired: both), "b")
        XCTAssertFalse(PushCore.allowsApprovalHandoff(userInfo: tap, paired: both))
        XCTAssertNil(PushCore.source(userInfo: tap, paired: left))
    }

    func testForgedOrMalformedPathsOpenNothing() {
        let bad: [Any?] = [
            "//evil.example", "https://evil.example/x", "javascript:alert(1)", "talos://x", "evil", "", "\\\\x",
            "/api/devices", "/media/abc", "/bridge", "/hook/x", "/ws", "/%6dedia/x", "/%61pi/x", "/%256dedia/x", "/%2F%2Fevil",
            "/a b", "/a\nb", "/" + String(repeating: "a", count: 600), 42, nil,
        ]
        for b in bad { XCTAssertNil(PushCore.navigatePath(info(b)), "\(String(describing: b))") }
        XCTAssertNil(PushCore.navigatePath([:]))
        XCTAssertNil(PushCore.navigatePath(["talos": "nope"]))
        XCTAssertNil(PushCore.navigatePath(["aps": ["alert": "x"]]))
    }

    func testClearDeliveredTakesOnlyTheNamedThreadsAndCards() {
        let delivered: [(identifier: String, threadIdentifier: String)] = [
            ("a", "thread:general"), ("b", "thread:r_AbCdEfGhIjKlMnOp"), ("c", "card:c_01"), ("d", ""), ("e", "thread:inbox"),
        ]
        XCTAssertEqual(PushCore.identifiersToClear(delivered: delivered, tags: ["thread:r_AbCdEfGhIjKlMnOp", "card:c_01"]), ["b", "c"])
        XCTAssertEqual(PushCore.identifiersToClear(delivered: delivered, tags: ["thread:general"]), ["a"])
        // nothing named, nothing removed; a blank tag never sweeps up a notification that has no thread
        XCTAssertEqual(PushCore.identifiersToClear(delivered: delivered, tags: []), [])
        XCTAssertEqual(PushCore.identifiersToClear(delivered: delivered, tags: [""]), [])
        let card = "card:c_01JABCDEFGHJKMNPQRSTVWXYZ0"
        let tray = delivered + [("f", card)]
        XCTAssertEqual(PushCore.identifiersToClear(delivered: tray, tags: [], pendingCards: []), ["f"])
        XCTAssertEqual(PushCore.identifiersToClear(delivered: tray, tags: [], pendingCards: [card]), [])
        // at most 50 tags are honoured
        let many = (0..<60).map { "thread:x\($0)" } + ["thread:general"]
        XCTAssertEqual(PushCore.identifiersToClear(delivered: delivered, tags: many), [])
    }
}

final class PushCoreIosWiringTests: XCTestCase {
    private func actions(_ category: String) -> [UNNotificationAction] {
        PushCore.notificationCategories().first { $0.identifier == category }?.actions ?? []
    }

    /// The delegate's whole decision for a pressed button, for every preview setting and every approval button (#445 R1-2): only
    /// Always lets an Approve through; a refused Approve that iOS ran in the background (no app shown) also tells the owner (R1-1).
    func testApprovalGateForEveryPreviewSettingAndApproval() {
        let expected: [(PushButton, UNShowPreviewsSetting, PushCore.ApprovalGate)] = [
            (PushCore.approveButton, .always, .proceed),
            (PushCore.approveButton, .whenAuthenticated, .openInstead),
            (PushCore.approveButton, .never, .openInstead),
            (PushCore.approveLowButton, .always, .proceed),
            (PushCore.approveLowButton, .whenAuthenticated, .openInsteadAndNotify),
            (PushCore.approveLowButton, .never, .openInsteadAndNotify),
            (PushCore.approveCardButton, .always, .proceed),
            (PushCore.approveCardButton, .whenAuthenticated, .openInsteadAndNotify),
            (PushCore.approveCardButton, .never, .openInsteadAndNotify),
        ]
        for (button, setting, gate) in expected {
            XCTAssertEqual(PushCore.approvalGate(identifier: button.identifier, previews: setting), gate, "\(button.identifier) \(setting.rawValue)")
        }
        // not an approval: never held, whatever the setting
        for button in [PushCore.openButton, PushCore.replyButton] {
            for setting in [UNShowPreviewsSetting.always, .whenAuthenticated, .never] {
                XCTAssertEqual(PushCore.approvalGate(identifier: button.identifier, previews: setting), .proceed)
            }
        }
        XCTAssertEqual(PushCore.approvalGate(identifier: "TALOS_ACT_SOMETHING_NEW", previews: .never), .proceed)
    }

    func testReplyAndLowRiskApproveNeedAnUnlockAndStayInTheBackground() {
        for (category, id) in [(RichPush.replyCategory, RichPush.replyActionId), (RichPush.cardLowCategory, RichPush.approveLowActionId)] {
            let built = actions(category).first { $0.identifier == id }
            XCTAssertNotNil(built, id)
            XCTAssertTrue(built?.options.contains(.authenticationRequired) ?? false, id)
            XCTAssertFalse(built?.options.contains(.foreground) ?? true, "\(id) must not bring the app forward")
        }
    }

    func testSignOutDeletesEveryKeychainItemTheNotificationsUse() {
        var deleted: [String] = []
        let id = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"
        PushCore.deleteNotificationSecrets(keyId: id) { deleted.append($0) }
        XCTAssertEqual(Set(deleted), ["enc.\(id)", "act.\(id)", "grant.\(id)", "acert.\(id)"])
        XCTAssertEqual(deleted.count, 4)
        var legacy: [String] = []
        PushCore.deleteLegacyNotificationSecrets { legacy.append($0) }
        XCTAssertEqual(Set(legacy), ["enc", "act", "grant", "acert"])
    }
}
