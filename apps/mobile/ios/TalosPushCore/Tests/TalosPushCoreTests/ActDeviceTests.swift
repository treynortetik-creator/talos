import CryptoKit
import XCTest
@testable import TalosPushCore

/// Approve from a notification for every card, checked against bytes the TypeScript side made
/// (packages/protocol/fixtures/act-device/vectors.json). The act key here is a throwaway software key; on a phone it is made in
/// the Secure Enclave. `swift-wire.json` beside the vectors is a frame this code signed, which act-device-swift.test.ts checks.
final class ActDeviceTests: XCTestCase {
    private static let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent().appendingPathComponent("packages/protocol/fixtures/act-device")

    private func vectors() throws -> [String: Any] {
        let data = try Data(contentsOf: Self.fixtures.appendingPathComponent("vectors.json"))
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    private func actKey(_ v: [String: Any]) throws -> P256.Signing.PrivateKey {
        try P256.Signing.PrivateKey(rawRepresentation: try XCTUnwrap(Base64URL.decode(v["act_priv_d"] as! String)))
    }

    private let now = ISO8601DateFormatter().date(from: "2026-11-01T18:00:00Z")!

    func testTheSigningStringIsTheOneTheRelayAndTheMacVerify() throws {
        let v = try vectors()
        let frame = v["frame"] as! [String: Any]
        let grant = try XCTUnwrap(RichPush.grantInfo(v["grant_json"] as! String))
        let cert = try XCTUnwrap(RichPush.actCertInfo(v["cert_json"] as! String))
        let input = RichPush.actCardSigningInput(
            deviceId: grant.deviceId, id: frame["id"] as! String, ts: frame["ts"] as! String, grantOsig: grant.osig,
            certOsig: cert.osig, body: frame["body"] as! String)
        XCTAssertEqual(input, v["signing_input"] as? String)
        let key = try P256.Signing.PublicKey(x963Representation: try XCTUnwrap(Base64URL.decode(cert.actPub)))
        let sig = try P256.Signing.ECDSASignature(rawRepresentation: try XCTUnwrap(Base64URL.decode(frame["asig"] as! String)))
        XCTAssertTrue(key.isValidSignature(sig, for: Data(input.utf8)))
    }

    func testACertificateNamesItsKeyAndDevice() throws {
        let v = try vectors()
        let json = v["cert_json"] as! String
        let device = v["device_id"] as! String
        XCTAssertTrue(RichPush.certNames(json, actPub: v["act_pub"] as! String, deviceId: device))
        XCTAssertFalse(RichPush.certNames(json, actPub: "B" + String(repeating: "a", count: 86), deviceId: device))
        XCTAssertFalse(RichPush.certNames(json, actPub: v["act_pub"] as! String, deviceId: "d_other"))
        XCTAssertNil(RichPush.actCertInfo(v["grant_json"] as! String), "a grant is not a certificate")
    }

    func testThePageIsToldWhichCertificateThePhoneHoldsOnlyWhileItIsForThisKeyAndDevice() throws {
        let v = try vectors()
        let json = v["cert_json"] as! String
        let pub = v["act_pub"] as! String
        let device = v["device_id"] as! String
        let osig = try XCTUnwrap(RichPush.actCertInfo(json)).osig
        let held = RichPush.actKeyAnswer(actPub: pub, certJson: json, deviceId: device)
        XCTAssertEqual(held, ["act_pub": pub, "cert_osig": osig])
        let other = "B" + String(repeating: "a", count: 86)
        XCTAssertEqual(RichPush.actKeyAnswer(actPub: other, certJson: json, deviceId: device), ["act_pub": other])
        XCTAssertEqual(RichPush.actKeyAnswer(actPub: pub, certJson: json, deviceId: "d_other"), ["act_pub": pub])
        XCTAssertEqual(RichPush.actKeyAnswer(actPub: pub, certJson: json, deviceId: nil), ["act_pub": pub])
        XCTAssertEqual(RichPush.actKeyAnswer(actPub: pub, certJson: nil, deviceId: device), ["act_pub": pub])
    }

    func testOnlyARefusedSignatureDropsTheCertificate() {
        XCTAssertTrue(RichPush.dropsActCert(status: 401, code: "bad_signature"))
        for (status, code) in [(200, nil), (nil, nil), (401, nil), (401, "bad_act_signature"), (403, "open_in_app"),
                               (409, "card_not_pending"), (500, "bad_signature")] as [(Int?, String?)] {
            XCTAssertFalse(RichPush.dropsActCert(status: status, code: code), "\(status ?? 0) \(code ?? "-")")
        }
    }

    func testARefusedTapForgetsTheCertificateItCarriedBeforeThePressHearsTheAnswer() {
        func run(cert: String?, answer: (Int?, String?), neverLeft: Bool = false) -> [String] {
            var log: [String] = []
            let transport = RichPush.droppingRefusedCert(
                cert, drop: { log.append("drop \($0)") },
                via: { body, reply in log.append("post \(body.count)"); reply(answer.0, answer.1, neverLeft) })
            transport(Data("x".utf8)) { status, code, left in
                log.append("reply \(status ?? 0) \(code ?? "-")\(left ? " never left" : "")")
            }
            return log
        }
        XCTAssertEqual(run(cert: "c1", answer: (401, "bad_signature")), ["post 1", "drop c1", "reply 401 bad_signature"])
        XCTAssertEqual(run(cert: "c1", answer: (200, nil)), ["post 1", "reply 200 -"])
        XCTAssertEqual(run(cert: "c1", answer: (nil, nil)), ["post 1", "reply 0 -"])
        XCTAssertEqual(run(cert: "c1", answer: (nil, nil), neverLeft: true), ["post 1", "reply 0 - never left"])
        // a Reply, or the older low-risk Approve, carries no certificate
        XCTAssertEqual(run(cert: nil, answer: (401, "bad_signature")), ["post 1", "reply 401 bad_signature"])
    }

    private func signed(_ v: [String: Any], act: RichPush.Act? = nil, cert: String? = nil) throws -> [String: String] {
        let key = try actKey(v)
        let body = act ?? .approve(cardId: "c_01JBF3V7Q8K2M4N6P8R0S2T4V7", payloadHash: "sha256:" + String(repeating: "a", count: 64),
                                   shown: "sha256:" + String(repeating: "b", count: 64))
        return try RichPush.signCardApprove(
            body, grantJson: v["grant_json"] as! String, certJson: cert ?? (v["cert_json"] as! String),
            id: "01JBF3V7Q8K2M4N6P8R0S2T4V9", now: now, sign: { try key.signature(for: $0).rawRepresentation })
    }

    func testAnApproveCarriesTheCertificateByteForByte() throws {
        let v = try vectors()
        let frame = try signed(v)
        XCTAssertEqual(frame["cert"], v["cert_json"] as? String)
        XCTAssertEqual(frame["grant"], v["grant_json"] as? String)
        XCTAssertEqual(frame["type"], "native.act")
        if ProcessInfo.processInfo.environment["TALOS_WRITE_SWIFT_WIRE"] != nil {
            try RichPush.wireJson(frame).write(to: Self.fixtures.appendingPathComponent("swift-wire.json"))
        }
    }

    func testOnlyAnApproveIsSignedAndOnlyForThisPhonesCertificate() throws {
        let v = try vectors()
        XCTAssertThrowsError(try signed(v, act: .reply(threadId: "general", text: "hi")))
        let other = (v["cert_json"] as! String).replacingOccurrences(of: v["device_id"] as! String, with: "d_aaaaaaaaaaaaaaaaaaaa")
        XCTAssertThrowsError(try signed(v, cert: other)) { XCTAssertEqual($0 as? RichPush.ActError, .noCert) }
    }

    private func content(risk: String?, card: String? = "c_1", hash: String? = "sha256:h") -> RichContent {
        RichContent(subtitle: nil, body: "x", kind: "card", threadId: nil, cardId: card, risk: risk, payloadHash: hash)
    }

    func testEveryCardWithAnIdAndHashGetsApproveWhenThePhoneHoldsACertificate() {
        for risk in ["low", "high", nil] {
            XCTAssertEqual(RichPush.category(for: content(risk: risk), actCert: true), "TALOS_CARD_ACT")
        }
        XCTAssertNil(RichPush.category(for: content(risk: "high", card: nil), actCert: true))
        XCTAssertNil(RichPush.category(for: content(risk: "high", hash: nil), actCert: true))
        // with no certificate nothing changes: only a low-risk whole card gets the older background button
        XCTAssertNil(RichPush.category(for: content(risk: "high"), actCert: false))
        XCTAssertNil(RichPush.category(for: content(risk: nil), actCert: false))
        XCTAssertEqual(RichPush.category(for: content(risk: "low"), actCert: false), "TALOS_CARD_LOW")
    }

    func testTheCategoryHasABackgroundApproveThatNeedsTheUnlockedPhone() throws {
        let category = try XCTUnwrap(PushCore.categories.first { $0.identifier == "TALOS_CARD_ACT" })
        XCTAssertEqual(category.buttons.map(\.title), ["Open", "Approve"])
        let approve = category.buttons[1]
        XCTAssertEqual(approve.identifier, "TALOS_ACT_APPROVE_CARD")
        XCTAssertTrue(approve.requiresAuthentication)
        XCTAssertFalse(approve.opensApp)
        XCTAssertEqual(PushCore.quickAction(identifier: approve.identifier), .approveCard)
        // a relay cannot pick it: it is dropped from a push the extension did not open
        let inbound = RichPush.Delivery(title: "a", subtitle: "", body: "b", category: "TALOS_CARD_ACT", userInfo: [:])
        XCTAssertEqual(RichPush.deliver(inbound, opened: nil).category, "")
    }

    func testAPressSignsOnlyTheWordsOnTheScreen() {
        let inbound = RichPush.Delivery(title: "a", subtitle: "", body: "b", category: "TALOS_CARD", userInfo: [:])
        let sealKey = P256.KeyAgreement.PrivateKey()
        let d = RichPush.deliver(
            inbound, opened: content(risk: "high"), keyId: "k", sealKey: sealKey, activeKeyId: "k", actCert: true)
        XCTAssertEqual(d.category, "TALOS_CARD_ACT")
        let shown = RichPush.Shown(title: d.title, subtitle: d.subtitle, body: d.body)
        XCTAssertEqual(
            RichPush.act(for: .approveCard, shown: shown, userInfo: d.userInfo, userText: nil),
            .approve(cardId: "c_1", payloadHash: "sha256:h", shown: RichPush.shownHash("x")))
        let other = RichPush.Shown(title: d.title, subtitle: d.subtitle, body: "other words")
        XCTAssertNil(RichPush.act(for: .approveCard, shown: other, userInfo: d.userInfo, userText: nil))
    }

    func testTheCertificateIsOneOfThePairingsSecretsAndRefusalsSayToOpenTalos() {
        XCTAssertTrue(PushCore.keychainAccounts(keyId: "k").contains("acert.k"))
        for code in ["bad_cert", "cert_mismatch"] {
            XCTAssertEqual(
                RichPush.outcome(status: 400, code: code),
                .failed("Notification buttons need Talos opened once to renew. Open Talos."))
        }
    }
}
