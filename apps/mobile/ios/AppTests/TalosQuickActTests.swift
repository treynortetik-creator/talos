import CryptoKit
import Foundation
import XCTest
@testable import TalosPushCore
import BridgeGuard
import TalosRelayCore

@testable import App

/// The Reply and card Approve presses, end to end through `TalosQuickAct.run` with the Keychain, the network and the clock replaced: what it reads,
/// what it sends and what it tells the owner, for a press on another relay's notification, on a relay that took an old relay's
/// place, on button data the extension did not make, and when the app moves on while the press is being signed.
final class TalosQuickActTests: XCTestCase {
    private let keyA = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"
    private let keyB = "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB"
    private let keyHostile = "DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD"
    private let originA = URL(string: "https://a.example.com")!
    private let originB = URL(string: "https://b.example.com")!

    private struct Keys {
        let enc = P256.KeyAgreement.PrivateKey()
        let act = P256.Signing.PrivateKey()
        func grant(device: String) -> String {
            let osig = String(repeating: "A", count: 86)
            return """
            {"type":"native.grant","device_id":"\(device)","osig":"\(osig)","exp":"2099-01-01T00:00:00Z","scopes":["reply"],"enc_pub":"\(Base64URL.encode(enc.publicKey.x963Representation))","act_pub":"\(Base64URL.encode(act.publicKey.x963Representation))"}
            """
        }
    }

    /// Everything the press touched, and the stand-ins for the Keychain (one set of keys per key id), the active relay and the network.
    private final class Rig {
        var keychain: [String: Keys] = [:]
        var grants: [String: String] = [:]
        var active: [(keyId: String, origin: URL)?] = []   // each look at the active relay takes the next; the last one repeats
        var looks = 0
        var keyReads: [String] = []
        var posts: [(url: URL, body: Data)] = []
        var failures: [String] = []
        var finished = 0
        /// The pairings the trust check refuses (a failed pairing, or one not verified in the last 24 hours). Anything else is allowed.
        var untrusted: Set<String> = []
        /// When set, each look at the trust answers the next value (the last one repeats): a fail that lands in the middle of a press.
        var trustScript: [Bool]?
        var trustLooks = 0

        var certs: [String: String] = [:]
        var enclave: [String: P256.Signing.PrivateKey] = [:]  // stands in for the Secure Enclave key
        /// What the relay answers a posted frame.
        var answer: (Int?, String?) = (200, nil)
        var neverLeft = false
        var dropped: [(keyId: String, cert: String)] = []

        func env() -> TalosQuickAct.Env {
            TalosQuickAct.Env(
                activeRelay: { [unowned self] in
                    defer { looks += 1 }
                    return active[min(looks, active.count - 1)]
                },
                encKey: { [unowned self] id in keyReads.append("enc.\(id)"); return keychain[id]?.enc },
                actKey: { [unowned self] id in keyReads.append("act.\(id)"); return keychain[id]?.act },
                grant: { [unowned self] id in keyReads.append("grant.\(id)"); return grants[id] },
                post: { [unowned self] url, body, reply in posts.append((url, body)); reply(answer.0, answer.1, neverLeft) },
                fail: { [unowned self] message, done in failures.append(message); done() },
                trusted: { [unowned self] id in
                    defer { trustLooks += 1 }
                    if let trustScript { return trustScript[min(trustLooks, trustScript.count - 1)] }
                    return !untrusted.contains(id)
                },
                now: { Date(timeIntervalSince1970: 1_800_000_000) },
                startBackgroundTask: { _ in {} },
                retryLater: { $0() },
                actCert: { [unowned self] id in keyReads.append("acert.\(id)"); return certs[id] },
                enclaveSigner: { [unowned self] id in
                    keyReads.append("acthi.\(id)")
                    return enclave[id].map { key in { try key.signature(for: $0).rawRepresentation } }
                },
                dropActCert: { [unowned self] id, cert in dropped.append((id, cert)) })
        }
    }

    private func pair(_ rig: Rig, _ keyId: String) -> Keys {
        let keys = Keys()
        rig.keychain[keyId] = keys
        rig.grants[keyId] = keys.grant(device: "dev-\(keyId)")
        return keys
    }

    /// The button data the extension leaves on a Reply notification for the pairing `keyId`, with its MAC.
    private func buttonData(_ keyId: String, sealedWith keys: Keys, thread: String = "general") -> [AnyHashable: Any] {
        var rich = ["r": keyId, "t": thread, "shown": "sha256:x"]
        rich["m"] = RichPush.richMac(rich, key: keys.enc)
        return [RichPush.richKey: rich]
    }

    private func press(_ rig: Rig, _ userInfo: [AnyHashable: Any]) {
        TalosQuickAct.run(.reply, shown: RichPush.Shown(title: "Talos", subtitle: "", body: "x"), userInfo: userInfo,
                          userText: "on my way", env: rig.env(), done: { rig.finished += 1 })
    }

    private let anotherRelay = "That notification is from another Talos server. Open Talos."

    func testAPressOnTheActivePairingsOwnNotificationIsSignedAndSentToItsRelay() throws {
        let rig = Rig()
        let keys = pair(rig, keyA)
        rig.active = [(keyA, originA)]
        press(rig, buttonData(keyA, sealedWith: keys))
        XCTAssertEqual(rig.failures, [])
        XCTAssertEqual(rig.posts.count, 1)
        XCTAssertEqual(rig.posts.first?.url.absoluteString, "https://a.example.com/api/native/act")
        let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(rig.posts.first?.body)) as? [String: Any])
        XCTAssertEqual(frame["type"] as? String, "native.act")
        XCTAssertEqual(frame["device_id"] as? String, "dev-\(keyA)")
        XCTAssertEqual(rig.finished, 1)
    }

    func testAPressOnAFailedOrUnverifiedForADayPairingReadsNoKeySendsNothingAndSaysSo() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        rig.active = [(keyA, originA)]
        rig.untrusted = [keyA]
        press(rig, buttonData(keyA, sealedWith: keys))
        XCTAssertEqual(rig.keyReads, [], "no Keychain read at all")
        XCTAssertTrue(rig.posts.isEmpty, "and nothing sent")
        XCTAssertEqual(rig.failures, ["Talos can't confirm your Mac. Open Talos."])
        XCTAssertEqual(rig.finished, 1)
    }

    func testAFailThatLandsWhileThePressIsBeingSignedStopsItBeforeThePost() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        rig.active = [(keyA, originA)]
        rig.trustScript = [true, false]   // trusted at the start of the press, failed by the time it is signed
        press(rig, buttonData(keyA, sealedWith: keys))
        XCTAssertTrue(rig.posts.isEmpty, "nothing is sent")
        XCTAssertEqual(rig.failures, ["Talos can't confirm your Mac. Open Talos."])
        XCTAssertEqual(rig.trustLooks, 2, "looked at the start and again just before the post")
        XCTAssertEqual(rig.finished, 1)
    }

    func testTheTrustFactsQuickActReadsComeFromTheActivePairingsOwnProfile() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func profile(key: String, verified: Date?, failed: Bool = false) -> RelayProfile {
            RelayProfile(id: "r_abcdefghijklmnopqrst", origin: originA, kind: .self, label: "a", bridgeFp: String(repeating: "A", count: 43),
                         deviceId: "", dataStoreId: UUID(uuidString: key)!, addedAt: now, lastVerifiedAt: verified, attestFailed: failed)!
        }
        let fresh = now.addingTimeInterval(-3600)
        XCTAssertTrue(TalosQuickAct.trusts(profile: profile(key: keyA, verified: fresh), keyId: keyA, now: now))
        XCTAssertFalse(TalosQuickAct.trusts(profile: profile(key: keyA, verified: fresh, failed: true), keyId: keyA, now: now), "failed")
        XCTAssertFalse(TalosQuickAct.trusts(profile: profile(key: keyA, verified: now.addingTimeInterval(-25 * 3600)), keyId: keyA, now: now), "25 hours")
        XCTAssertFalse(TalosQuickAct.trusts(profile: profile(key: keyA, verified: now.addingTimeInterval(-24 * 3600)), keyId: keyA, now: now), "exactly 24 hours")
        XCTAssertFalse(TalosQuickAct.trusts(profile: profile(key: keyA, verified: nil), keyId: keyA, now: now), "never verified")
        XCTAssertFalse(TalosQuickAct.trusts(profile: profile(key: keyA, verified: now.addingTimeInterval(60)), keyId: keyA, now: now), "a future time")
        XCTAssertFalse(TalosQuickAct.trusts(profile: profile(key: keyB, verified: fresh), keyId: keyA, now: now), "another pairing's facts never count")
        XCTAssertFalse(TalosQuickAct.trusts(profile: nil, keyId: keyA, now: now), "no stored pairing")
        XCTAssertEqual(RelayProfile.trustWindow, RelayTrust.hardBlockAfter, "the screen and the button use the same 24 hours")
    }

    func testAPressOnAnotherRelaysNotificationReadsNoKeyAndSendsNothing() {
        let rig = Rig()
        let keysA = pair(rig, keyA)
        _ = pair(rig, keyB)
        rig.active = [(keyB, originB)]          // the app moved to B; the notification is A's
        press(rig, buttonData(keyA, sealedWith: keysA))
        XCTAssertEqual(rig.keyReads, [], "no Keychain read at all")
        XCTAssertTrue(rig.posts.isEmpty, "and nothing sent: the text never reaches B")
        XCTAssertEqual(rig.failures, [anotherRelay])
        XCTAssertEqual(rig.finished, 1)
    }

    func testARelayThatTookTheOldRelaysPlaceNeverGetsTheOldKeysOrGrant() {
        // The hostile relay claimed relay A's id, so the app now shows it as "the same relay". The phone gave it a new key id
        // when it was scanned, and A's keys were deleted. Even if A's keys were still in the Keychain, a press on A's
        // notification names A's key id, which is not the active pairing, so nothing is read or sent.
        let rig = Rig()
        let keysA = pair(rig, keyA)
        rig.active = [(keyHostile, originB)]
        press(rig, buttonData(keyA, sealedWith: keysA))
        XCTAssertEqual(rig.keyReads, [])
        XCTAssertTrue(rig.posts.isEmpty)
        XCTAssertEqual(rig.failures, [anotherRelay])
    }

    func testButtonDataWithNoMacIsRefusedBeforeAnyActionKeyOrGrantIsRead() {
        let rig = Rig()
        _ = pair(rig, keyA)
        rig.active = [(keyA, originA)]
        // what a push that skipped the extension could carry: the right names, no MAC
        press(rig, [RichPush.richKey: ["r": keyA, "t": "general", "shown": "sha256:x"]])
        XCTAssertTrue(rig.posts.isEmpty)
        XCTAssertFalse(rig.keyReads.contains { $0.hasPrefix("act.") || $0.hasPrefix("grant.") })
        XCTAssertEqual(rig.failures.count, 1)
        XCTAssertEqual(rig.finished, 1)
    }

    func testButtonDataWithAForgedOrChangedMacIsRefused() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        rig.active = [(keyA, originA)]
        // a MAC made with some other key
        press(rig, buttonData(keyA, sealedWith: Keys()))
        // a real MAC, but a field changed afterwards (the Reply is sent to another thread)
        var changed = buttonData(keyA, sealedWith: keys)
        var rich = changed[RichPush.richKey] as! [String: String]
        rich["t"] = "someone-elses-thread"
        changed[RichPush.richKey] = rich
        press(rig, changed)
        XCTAssertTrue(rig.posts.isEmpty)
        XCTAssertEqual(rig.failures.count, 2)
        XCTAssertFalse(rig.keyReads.contains { $0.hasPrefix("act.") || $0.hasPrefix("grant.") })
    }

    func testThePressIsNotSentIfTheAppMovedToAnotherRelayWhileItWasSigned() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        _ = pair(rig, keyB)
        rig.active = [(keyA, originA), (keyB, originB)]   // A when the press starts, B just before it would be sent
        press(rig, buttonData(keyA, sealedWith: keys))
        XCTAssertTrue(rig.posts.isEmpty)
        XCTAssertEqual(rig.failures, [anotherRelay])
        XCTAssertEqual(rig.finished, 1)
    }

    func testAReplyWithNoAnswerSaysNoSignalOnlyIfItNeverLeftAndRetriesTheSameFrame() {
        for (neverLeft, notice) in [(false, QuickActRun.unconfirmedMessage), (true, QuickActRun.noSignalMessage)] {
            let rig = Rig()
            let keys = pair(rig, keyA)
            rig.active = [(keyA, originA)]
            rig.answer = (nil, nil)
            rig.neverLeft = neverLeft
            press(rig, buttonData(keyA, sealedWith: keys))
            XCTAssertEqual(rig.failures, [notice])
            XCTAssertEqual(rig.posts.count, 2)
            XCTAssertEqual(rig.posts.first?.body, rig.posts.last?.body, "the same id, so the relay posts the reply at most once")
            XCTAssertEqual(rig.finished, 1)
        }
    }

    func testAPairingWithNoGrantYetSaysButtonsAreOff() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        rig.grants[keyA] = nil
        rig.active = [(keyA, originA)]
        press(rig, buttonData(keyA, sealedWith: keys))
        XCTAssertTrue(rig.posts.isEmpty)
        XCTAssertEqual(rig.failures, ["Notification buttons are off on this phone. Open Talos and tap Show message text."])
    }

    // MARK: Approve on a card, signed by the act-device key

    private let cardId = "c_01JBF3V7Q8K2M4N6P8R0S2T4V7"
    private let cardHash = "sha256:" + String(repeating: "a", count: 64)

    /// A high-risk email card's notification as the extension delivers it to a phone that holds a certificate.
    private func cardNotification(_ keyId: String, sealedWith keys: Keys) -> RichPush.Delivery {
        let inbound = RichPush.Delivery(title: "Talos", subtitle: "", body: "New card", category: "TALOS_OPEN", userInfo: [:])
        let content = RichContent(subtitle: "General", body: "Send the weekly note\nTo: alex@example.com", kind: "card",
                                  threadId: nil, cardId: cardId, risk: "high", payloadHash: cardHash)
        return RichPush.deliver(inbound, opened: content, keyId: keyId, sealKey: keys.enc, activeKeyId: keyId, actCert: true)
    }

    private func certify(_ rig: Rig, _ keyId: String) -> P256.Signing.PrivateKey {
        let key = P256.Signing.PrivateKey()
        rig.enclave[keyId] = key
        rig.certs[keyId] = """
        {"type":"native.act_device","device_id":"dev-\(keyId)","act_pub":"\(Base64URL.encode(key.publicKey.x963Representation))","osig":"\(String(repeating: "C", count: 86))"}
        """
        return key
    }

    private func tapApprove(_ rig: Rig, _ d: RichPush.Delivery) {
        TalosQuickAct.run(.approveCard, shown: RichPush.Shown(title: d.title, subtitle: d.subtitle, body: d.body),
                          userInfo: d.userInfo, userText: nil, env: rig.env(), done: { rig.finished += 1 })
    }

    func testApproveOnAHighRiskCardsNotificationSendsOneFrameSignedByTheCertifiedKey() throws {
        let rig = Rig()
        let keys = pair(rig, keyA)
        let enclaveKey = certify(rig, keyA)
        rig.active = [(keyA, originA)]
        let d = cardNotification(keyA, sealedWith: keys)
        XCTAssertEqual(d.category, "TALOS_CARD_ACT")
        XCTAssertEqual(PushCore.quickAction(identifier: "TALOS_ACT_APPROVE_CARD"), .approveCard)
        tapApprove(rig, d)
        XCTAssertEqual(rig.failures, [])
        XCTAssertEqual(rig.finished, 1)
        XCTAssertEqual(rig.posts.count, 1)
        XCTAssertFalse(rig.keyReads.contains("act.\(keyA)"), "the notification key signs nothing here")
        let frame = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(rig.posts.first?.body)) as? [String: Any])
        XCTAssertEqual(frame["cert"] as? String, rig.certs[keyA])
        let body = try XCTUnwrap(frame["body"] as? String)
        XCTAssertTrue(body.contains(cardId) && body.contains(cardHash) && body.contains("approve"))
        let input = RichPush.actCardSigningInput(
            deviceId: "dev-\(keyA)", id: try XCTUnwrap(frame["id"] as? String), ts: try XCTUnwrap(frame["ts"] as? String),
            grantOsig: String(repeating: "A", count: 86), certOsig: String(repeating: "C", count: 86), body: body)
        let asig = try XCTUnwrap(Base64URL.decode(try XCTUnwrap(frame["asig"] as? String)))
        XCTAssertTrue(enclaveKey.publicKey.isValidSignature(
            try P256.Signing.ECDSASignature(rawRepresentation: asig), for: Data(input.utf8)))
    }

    func testApproveWithNoCertificateSendsNothingAndSaysToOpenTalos() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        rig.active = [(keyA, originA)]
        tapApprove(rig, cardNotification(keyA, sealedWith: keys))
        XCTAssertTrue(rig.posts.isEmpty)
        XCTAssertEqual(rig.failures, ["Approve from notifications needs Talos opened once. Open Talos."])
        XCTAssertEqual(rig.finished, 1)
    }

    func testARevokedDevicesApproveIsRefusedAndTheOwnerIsTold() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        _ = certify(rig, keyA)
        rig.active = [(keyA, originA)]
        rig.answer = (401, "bad_signature")   // what the relay answers a revoked device's tap
        tapApprove(rig, cardNotification(keyA, sealedWith: keys))
        XCTAssertEqual(rig.posts.count, 1, "not retried")
        XCTAssertEqual(rig.failures, ["Notification buttons need Talos opened once to renew. Open Talos."])
        XCTAssertEqual(rig.finished, 1)
    }

    func testARefusedSignatureDropsTheCertificateThatPressCarriedSoTheNextOpenMakesANewOne() {
        let rig = Rig()
        let keys = pair(rig, keyA)
        _ = certify(rig, keyA)
        rig.active = [(keyA, originA)]
        rig.answer = (401, "bad_signature")   // e.g. the relay holds another certificate than this phone
        tapApprove(rig, cardNotification(keyA, sealedWith: keys))
        XCTAssertEqual(rig.dropped.map(\.keyId), [keyA])
        XCTAssertEqual(rig.dropped.map(\.cert), [rig.certs[keyA]])
    }

    func testAnyOtherAnswerAndARefusedReplyKeepTheCertificate() {
        for answer in [(200, nil), (409, "card_not_pending"), (403, "open_in_app"), (500, nil)] as [(Int?, String?)] {
            let rig = Rig()
            let keys = pair(rig, keyA)
            _ = certify(rig, keyA)
            rig.active = [(keyA, originA)]
            rig.answer = answer
            tapApprove(rig, cardNotification(keyA, sealedWith: keys))
            XCTAssertEqual(rig.dropped.count, 0, "\(answer)")
        }
        // a Reply is signed by the notification key: its refusal says nothing about the certificate
        let rig = Rig()
        let keys = pair(rig, keyA)
        _ = certify(rig, keyA)
        rig.active = [(keyA, originA)]
        rig.answer = (401, "bad_signature")
        press(rig, buttonData(keyA, sealedWith: keys))
        XCTAssertEqual(rig.posts.count, 1)
        XCTAssertEqual(rig.dropped.count, 0)
    }
}
