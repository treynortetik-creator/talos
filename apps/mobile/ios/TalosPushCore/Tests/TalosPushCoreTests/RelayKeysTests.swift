import CryptoKit
import XCTest
@testable import TalosPushCore

/// The notification keys, the grant and the buttons belong to one pairing each (named by an id the phone minted, never by the
/// relay's own id): a push opens only with the key of the pairing that sealed it, and its buttons work only while that pairing is
/// the active one and only if the extension made them.
final class RelayKeysTests: XCTestCase {
    private let keyA = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA"
    private let keyB = "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB"

    private static let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("packages/protocol/fixtures/push-rich")

    private func vectors() throws -> [String: Any] {
        let data = try Data(contentsOf: Self.fixtures.appendingPathComponent("vectors.json"))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func theKeyThatOpensTheVectors(_ v: [String: Any]) throws -> P256.KeyAgreement.PrivateKey {
        try P256.KeyAgreement.PrivateKey(rawRepresentation: try XCTUnwrap(Base64URL.decode(v["enc_priv_d"] as! String)))
    }

    func testAPushOpensWithTheKeyOfThePairingThatSealedIt() throws {
        let v = try vectors()
        let r = v["reply"] as! [String: Any]
        let deviceId = v["device_id"] as! String
        let candidates = [
            RichPush.SealCandidate(keyId: keyB, key: P256.KeyAgreement.PrivateKey(), deviceId: deviceId),
            RichPush.SealCandidate(keyId: keyA, key: try theKeyThatOpensTheVectors(v), deviceId: deviceId),
        ]
        let opened = try XCTUnwrap(RichPush.open(envelope: r["envelope"] as! [String: Any], candidates: candidates, kind: "reply", cardId: nil))
        XCTAssertEqual(opened.keyId, keyA, "the pairing is the one whose key opened the seal, not a name the push carries")
        XCTAssertEqual(opened.content.threadId, "general")
    }

    private let replyContent = RichContent(subtitle: "General", body: "Done", kind: "reply", threadId: "general", cardId: nil, risk: nil, payloadHash: nil)
    private let sealKey = P256.KeyAgreement.PrivateKey()

    private func inbound() -> RichPush.Delivery {
        RichPush.Delivery(title: "Talos", subtitle: "", body: "New reply", category: "TALOS_OPEN", userInfo: ["talos": ["v": 1, "kind": "reply"]])
    }

    func testAPushFromAnotherPairingShowsItsWordsWithNoButtonAndNoButtonData() {
        for active in [keyB, nil] as [String?] {
            let d = RichPush.deliver(inbound(), opened: replyContent, keyId: keyA, sealKey: sealKey, activeKeyId: active)
            XCTAssertEqual(d.body, "Done", "the owner paired that relay, so its words show")
            XCTAssertEqual(d.category, "TALOS_OPEN", "but nothing that signs is offered")
            XCTAssertNil(d.userInfo[RichPush.richKey])
            XCTAssertEqual(d.userInfo[PushCore.textMarkerKey] as? String, PushCore.textMarkerValue, "it is still taken back when text goes off")
        }
    }

    private func maced(_ fields: [String: String]) -> [AnyHashable: Any] {
        var rich = fields
        rich["m"] = RichPush.richMac(fields, key: sealKey)
        return [RichPush.richKey: rich]
    }

    func testButtonDataTheExtensionMadeIsAuthenticAndAnyChangeIsNot() {
        let fields = ["r": keyA, "t": "general", "shown": "sha256:abc"]
        XCTAssertTrue(RichPush.pressIsAuthentic(userInfo: maced(fields), sealKey: sealKey))
        for (field, forged) in [("t", "other"), ("c", "c_1"), ("h", "sha256:h"), ("shown", "sha256:zzz"), ("r", keyB)] {
            var info = maced(fields)
            var rich = info[RichPush.richKey] as! [String: String]
            rich[field] = forged
            info[RichPush.richKey] = rich
            XCTAssertFalse(RichPush.pressIsAuthentic(userInfo: info, sealKey: sealKey), "a changed \(field)")
        }
    }

    func testButtonDataWithNoMacOrAnotherKeysMacIsRefused() {
        let fields = ["r": keyA, "t": "general", "shown": "sha256:abc"]
        XCTAssertFalse(RichPush.pressIsAuthentic(userInfo: [RichPush.richKey: fields], sealKey: sealKey), "a push that skipped the extension")
        XCTAssertFalse(RichPush.pressIsAuthentic(userInfo: [RichPush.richKey: fields.merging(["m": "AAAA"]) { $1 }], sealKey: sealKey))
        XCTAssertFalse(RichPush.pressIsAuthentic(userInfo: [RichPush.richKey: fields.merging(["m": "not base64 !"]) { $1 }], sealKey: sealKey))
        XCTAssertFalse(RichPush.pressIsAuthentic(userInfo: maced(fields), sealKey: P256.KeyAgreement.PrivateKey()), "another pairing's key")
        XCTAssertFalse(RichPush.pressIsAuthentic(userInfo: [:], sealKey: sealKey))
    }

    func testOneFieldOfTheMacInputCannotRunIntoTheNext() {
        XCTAssertNotEqual(RichPush.richMacInput(["t": "a", "c": "bc"]), RichPush.richMacInput(["t": "ab", "c": "c"]))
        XCTAssertEqual(RichPush.richMacInput(["t": "x", "m": "ignored"]), RichPush.richMacInput(["t": "x"]), "m is not covered")
    }
}
