import CryptoKit
import Foundation

// Rich notifications on the phone (docs/IOS-PUSH.md "Message text and quick actions"). Everything here is pure: no UIKit, no
// Keychain, no network, so `swift test` runs it on any Mac. The notification extension opens a seal with it, and the app signs
// a Reply or an Approve with it. packages/protocol/src/push-rich.ts is the other half; RichPushTests reads the vectors that file's
// generator writes (packages/protocol/fixtures/push-rich), so a change on either side that the other does not follow goes red.

public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func decode(_ s: String) -> Data? {
        guard s.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while t.count % 4 != 0 { t += "=" }
        return Data(base64Encoded: t)
    }
}

/// What the relay sealed for one push (`RichContent` in push-rich.ts). Unknown fields are ignored; a field of the wrong type
/// makes the whole seal unusable, and the notification stays the fixed phrase Apple delivered.
public struct RichContent: Equatable, Sendable {
    public let subtitle: String?
    public let body: String
    public let kind: String
    public let threadId: String?
    public let cardId: String?
    public let risk: String?
    public let payloadHash: String?
}

public enum RichPush {
    public static let replyCategory = "TALOS_REPLY"
    public static let cardLowCategory = "TALOS_CARD_LOW"
    public static let replyActionId = "TALOS_ACT_REPLY"
    public static let approveLowActionId = "TALOS_ACT_APPROVE_LOW"
    /// The card notification of a phone that holds an act-device certificate: Approve runs in the background for every card.
    public static let cardActCategory = "TALOS_CARD_ACT"
    public static let approveCardActionId = "TALOS_ACT_APPROVE_CARD"
    /// The HKDF info string, the same bytes as SEAL_INFO.
    static let sealInfo = "talos-push/v1 aes-256-gcm"
    public static let replyMaxChars = 4000
    /// The title of every notification whose seal opened. The extension sets it itself, whatever title the alert carried, and
    /// it is part of `shownHash` (NOTICE_TITLE in push-rich.ts).
    public static let noticeTitle = "Talos"
    /// The categories that sign something on a press. Only the extension may set them, from a seal it opened.
    static let signingCategories: Set<String> = [replyCategory, cardLowCategory, cardActCategory]
    /// Where the extension leaves what a press needs (`act(for:shown:userInfo:userText:)`).
    static let richKey = "talos_rich"
    /// The `shownHash` version an Approve is signed with (SHOWN_VERSION in push-rich.ts).
    public static let shownVersion = "3"

    /// What the relay and the phone both bind a seal to: the device, the kind of push, the card (if any) and a random push id.
    public static func sealAad(deviceId: String, kind: String, cardId: String?, pushId: String) -> Data {
        Data("talos-push/v1|\(deviceId)|\(kind)|\(cardId ?? "")|\(pushId)".utf8)
    }

    /// Opens `talos.enc`. Returns nil for anything that is not a seal made for THIS phone, device, kind and card: a wrong key, a
    /// changed id, a lifted seal, a short or garbled field. It never throws and never returns partial text.
    public static func open(envelope: [String: Any], key: P256.KeyAgreement.PrivateKey, deviceId: String, kind: String, cardId: String?)
        -> RichContent?
    {
        guard envelope["v"] as? Int == 1,
              let pushId = envelope["id"] as? String, pushId.count == 22,
              let epkText = envelope["epk"] as? String, let epk = Base64URL.decode(epkText), epk.count == 65, epk[0] == 4,
              let ivText = envelope["iv"] as? String, let iv = Base64URL.decode(ivText), iv.count == 12,
              let ctText = envelope["ct"] as? String, let ct = Base64URL.decode(ctText), ct.count > 16
        else { return nil }
        do {
            let peer = try P256.KeyAgreement.PublicKey(x963Representation: epk)
            let secret = try key.sharedSecretFromKeyAgreement(with: peer)
            let aesKey = secret.hkdfDerivedSymmetricKey(using: SHA256.self, salt: epk, sharedInfo: Data(sealInfo.utf8), outputByteCount: 32)
            let box = try AES.GCM.SealedBox(
                nonce: AES.GCM.Nonce(data: iv), ciphertext: ct.prefix(ct.count - 16), tag: ct.suffix(16))
            let plain = try AES.GCM.open(box, using: aesKey, authenticating: sealAad(deviceId: deviceId, kind: kind, cardId: cardId, pushId: pushId))
            return content(from: plain)
        } catch {
            return nil
        }
    }

    /// One pairing's seal key, for `open(envelope:candidates:kind:cardId:)`. `keyId` is the phone-minted id of the pairing
    /// (`PushCore.keychainAccount`), not the relay's own id.
    public struct SealCandidate {
        public let keyId: String
        public let key: P256.KeyAgreement.PrivateKey
        public let deviceId: String

        public init(keyId: String, key: P256.KeyAgreement.PrivateKey, deviceId: String) {
            self.keyId = keyId
            self.key = key
            self.deviceId = deviceId
        }
    }

    /// Opens a seal with each stored pairing's key in turn. The seal opens only with the key (and device id) of the pairing that
    /// made it, so the pairing that opened it IS the push's relay: nothing the push says about where it came from is believed.
    /// nil when no stored pairing's key opens it.
    public static func open(envelope: [String: Any], candidates: [SealCandidate], kind: String, cardId: String?)
        -> (keyId: String, key: P256.KeyAgreement.PrivateKey, content: RichContent)?
    {
        for c in candidates {
            if let content = open(envelope: envelope, key: c.key, deviceId: c.deviceId, kind: kind, cardId: cardId) {
                return (c.keyId, c.key, content)
            }
        }
        return nil
    }

    static func content(from plain: Data) -> RichContent? {
        guard let json = try? JSONSerialization.jsonObject(with: plain) as? [String: Any],
              json["v"] as? Int == 1, let body = json["b"] as? String, let kind = json["k"] as? String else { return nil }
        func opt(_ k: String) -> String?? {
            guard let v = json[k] else { return .some(nil) }
            guard let s = v as? String else { return nil }
            return .some(s)
        }
        guard let s = opt("s"), let t = opt("t"), let c = opt("c"), let r = opt("r"), let h = opt("h") else { return nil }
        return RichContent(subtitle: s, body: body, kind: kind, threadId: t, cardId: c, risk: r, payloadHash: h)
    }

    /// The hash of everything the notification displayed: the title, the subtitle (the thread name, or none) and the body
    /// (`shownHash` in push-rich.ts). The title's and the subtitle's UTF-8 lengths go first so neither can run into the next.
    public static func shownHash(_ displayed: String, subtitle: String? = nil, title: String = noticeTitle) -> String {
        let sub = subtitle ?? ""
        let digest = SHA256.hash(
            data: Data("talos-shown/v3\n\(title.utf8.count)\n\(title)\n\(sub.utf8.count)\n\(sub)\n\(displayed)".utf8))
        return "sha256:" + digest.map { String(format: "%02x", $0) }.joined()
    }

    /// Which buttons this notification gets once it is open. A Reply needs a thread to go to. With an act-device certificate
    /// (`actCert`), every card that arrived with its id and hash gets a background Approve, whatever its kind or risk. Without
    /// one, only a low-risk card the text shows whole does (the relay sends `risk` with id and hash only then, or the risk is
    /// high). Anything else keeps the category Apple delivered (Open, or the card's Open / Approve which opens the app).
    public static func category(for c: RichContent, actCert: Bool = false) -> String? {
        switch c.kind {
        case "reply": return c.threadId != nil ? replyCategory : nil
        case "card":
            guard c.cardId != nil, c.payloadHash != nil else { return nil }
            if actCert { return cardActCategory }
            return c.risk == "low" ? cardLowCategory : nil
        default: return nil
        }
    }

    // MARK: what the extension delivers

    /// The parts of a notification the extension reads and writes, with no UserNotifications type in it so it can be tested.
    public struct Delivery {
        public var title: String
        public var subtitle: String
        public var body: String
        public var category: String
        public var userInfo: [AnyHashable: Any]

        public init(title: String, subtitle: String, body: String, category: String, userInfo: [AnyHashable: Any]) {
            self.title = title
            self.subtitle = subtitle
            self.body = body
            self.category = category
            self.userInfo = userInfo
        }
    }

    /// What the extension shows for a push Apple delivered as `inbound`, given what its seal held (nil when there was no seal
    /// or it did not open). Button data and a Reply or Approve category come only from a seal this phone opened: whatever the
    /// relay put there itself is dropped, so a push that did not open is plain, with no button that signs.
    ///
    /// `keyId` and `sealKey` are the pairing whose key opened the seal and `activeKeyId` the pairing the app is on. A push from any
    /// other pairing shows its words with no Reply or Approve and no button data, so a press can never act for a relay the app has
    /// left. The buttons' data names the pairing (`r`) and carries a MAC (`m`) made with a key derived from the seal key
    /// (`richMac`), which only this extension can make: a push that skipped the extension cannot forge button data a press will
    /// accept. Without a `keyId` the buttons carry neither, and a press refuses them.
    public static func deliver(
        _ inbound: Delivery, opened: RichContent?, keyId: String? = nil, sealKey: P256.KeyAgreement.PrivateKey? = nil,
        activeKeyId: String? = nil, actCert: Bool = false, macName: String? = nil
    ) -> Delivery {
        var out = inbound
        out.userInfo.removeValue(forKey: richKey)
        out.userInfo.removeValue(forKey: PushCore.fromKey)
        if signingCategories.contains(out.category) { out.category = "" }
        if var talos = out.userInfo["talos"] as? [String: Any] {
            talos.removeValue(forKey: "enc")
            out.userInfo["talos"] = talos
        }
        guard let content = opened else { return out }
        // Everything displayed comes from the seal or is fixed here, so `shown` covers all of it.
        // With more than one Mac the phone puts that Mac's name here itself: it never goes through Apple or the server.
        out.title = macName ?? noticeTitle
        out.subtitle = content.subtitle ?? ""
        out.body = content.body
        // Marks this notification as holding opened words, so sign-out and "fixed phrase only" can take it off the screen.
        out.userInfo[PushCore.textMarkerKey] = PushCore.textMarkerValue
        // Names the pairing whose key opened it, so a tap, "on screen now" and "read" never cross from one Mac to another.
        if let keyId { out.userInfo[PushCore.fromKey] = keyId }
        if let keyId, keyId != activeKeyId || sealKey == nil { return out }
        if let category = category(for: content, actCert: actCert) {
            out.category = category
            // What the app needs to act on a button press, taken from inside the seal: where a Reply goes, which card an
            // Approve is for and the hash of the words shown. The sealed bytes are dropped.
            // the hash always covers the fixed "Talos" (the relay, the bridge and the page hash that), whatever Mac name the phone shows
            var rich: [String: String] = ["shown": shownHash(out.body, subtitle: out.subtitle, title: noticeTitle)]
            if let t = content.threadId { rich["t"] = t }
            if let id = content.cardId { rich["c"] = id }
            if let h = content.payloadHash { rich["h"] = h }
            if let keyId, let sealKey {
                rich["r"] = keyId
                rich["m"] = richMac(rich, key: sealKey)
            }
            out.userInfo[richKey] = rich
        }
        return out
    }

    // MARK: acting

    /// A ULID (Crockford base32, 48-bit time then 80 random bits). One per button press; a retry reuses it.
    public static func newActId(nowMs: UInt64 = UInt64(Date().timeIntervalSince1970 * 1000), random: () -> UInt8 = { UInt8.random(in: 0...255) }) -> String {
        let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
        var out = [Character]()
        var t = nowMs
        for _ in 0..<10 { out.append(alphabet[Int(t & 31)]); t >>= 5 }
        out.reverse()
        var bits: UInt32 = 0, have = 0
        var chars = [Character]()
        while chars.count < 16 {
            bits = (bits << 8) | UInt32(random()); have += 8
            while have >= 5 && chars.count < 16 { have -= 5; chars.append(alphabet[Int((bits >> UInt32(have)) & 31)]) }
        }
        return String(out + chars)
    }

    /// The fields of a stored grant the phone needs. nil when it is not a grant for this build to use.
    public struct GrantInfo: Equatable, Sendable {
        public let deviceId: String
        public let osig: String
        public let expMs: Double
        public let scopes: [String]
    }

    public static func grantInfo(_ grantJson: String) -> GrantInfo? {
        guard let json = try? JSONSerialization.jsonObject(with: Data(grantJson.utf8)) as? [String: Any],
              json["type"] as? String == "native.grant", let device = json["device_id"] as? String,
              let osig = json["osig"] as? String, osig.count == 86, let exp = json["exp"] as? String,
              let scopes = json["scopes"] as? [String], let expDate = iso(exp) else { return nil }
        return GrantInfo(deviceId: device, osig: osig, expMs: expDate.timeIntervalSince1970 * 1000, scopes: scopes)
    }

    static func iso(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: s) ?? ISO8601DateFormatter().date(from: s)
    }

    public enum Act: Equatable, Sendable {
        case reply(threadId: String, text: String)
        case approve(cardId: String, payloadHash: String, shown: String)

        var scope: String {
            switch self { case .reply: return "reply"; case .approve: return "approve_low" }
        }
        /// JSON with sorted keys; the Mac parses it, so only the content matters, and the signature covers these exact bytes.
        var bodyJson: String {
            let dict: [String: String]
            switch self {
            case let .reply(thread, text): dict = ["a": "reply", "thread_id": thread, "text": text]
            case let .approve(card, hash, shown):
                // `shown_v` says this phone hashed what its own screen displayed (SHOWN_VERSION in push-rich.ts).
                dict = ["a": "approve", "card_id": card, "payload_hash": hash, "shown": shown, "shown_v": shownVersion]
            }
            let data = (try? JSONSerialization.data(withJSONObject: dict, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data()
            return String(decoding: data, as: UTF8.self)
        }
    }

    public enum ActError: Error, Equatable { case noGrant, grantExpired, noScope, empty, tooLong, noCert }

    // MARK: the act-device certificate (packages/protocol/src/act-device.ts)

    /// The fields of a stored certificate the phone needs. It has no expiry: revoking the device is what turns it off.
    public struct ActCertInfo: Equatable, Sendable {
        public let deviceId: String
        public let actPub: String
        public let osig: String
    }

    public static func actCertInfo(_ certJson: String) -> ActCertInfo? {
        guard let json = try? JSONSerialization.jsonObject(with: Data(certJson.utf8)) as? [String: Any],
              json["type"] as? String == "native.act_device", let device = json["device_id"] as? String,
              let pub = json["act_pub"] as? String, let osig = json["osig"] as? String, osig.count == 86 else { return nil }
        return ActCertInfo(deviceId: device, actPub: pub, osig: osig)
    }

    /// True when the certificate is for exactly this key and this device.
    public static func certNames(_ certJson: String, actPub: String, deviceId: String) -> Bool {
        guard let c = actCertInfo(certJson) else { return false }
        return c.actPub == actPub && c.deviceId == deviceId
    }

    /// What the page is told about the act-device key: its public half, and the signature of the stored certificate while that
    /// certificate is for this key and this device. The relay takes a tap only under the very certificate it holds, so the page
    /// makes a new one when this signature is missing or is not the relay's.
    public static func actKeyAnswer(actPub: String, certJson: String?, deviceId: String?) -> [String: String] {
        var answer = ["act_pub": actPub]
        if let cert = certJson.flatMap(actCertInfo), cert.actPub == actPub, cert.deviceId == deviceId {
            answer["cert_osig"] = cert.osig
        }
        return answer
    }

    /// Whether the relay's answer to a tap signed under the certificate says to forget that certificate. The relay refuses
    /// one it does not hold as a bad signature; with it gone, the next time the app opens a new one is made.
    public static func dropsActCert(status: Int?, code: String?) -> Bool {
        status == 401 && code == "bad_signature"
    }

    /// How a tap is sent when it was signed under `cert` (nil: it was not). An answer that refuses that certificate drops it
    /// first, so it is gone by the time the press ends.
    public static func droppingRefusedCert(
        _ cert: String?, drop: @escaping (String) -> Void, via transport: @escaping QuickActRun.Transport
    ) -> QuickActRun.Transport {
        guard let cert else { return transport }
        return { body, reply in
            transport(body) { status, code, neverLeft in
                if dropsActCert(status: status, code: code) { drop(cert) }
                reply(status, code, neverLeft)
            }
        }
    }

    /// The exact string the act-device key signs (`actCardSigningInput`).
    public static func actCardSigningInput(
        deviceId: String, id: String, ts: String, grantOsig: String, certOsig: String, body: String
    ) -> String {
        "talos-act-card/v1\n\(deviceId)\n\(id)\n\(ts)\n\(grantOsig)\n\(certOsig)\n\(body)"
    }

    /// An Approve signed by the act-device key. `sign` returns the raw 64-byte signature of the bytes it is given (the Secure
    /// Enclave in the app, a software key in tests). The grant and the certificate travel as the exact strings the relay holds.
    /// Only an Approve is ever signed this way, and only with a certificate for the grant's device.
    public static func signCardApprove(
        _ act: Act, grantJson: String, certJson: String, id: String, now: Date, sign: (Data) throws -> Data
    ) throws -> [String: String] {
        guard let g = grantInfo(grantJson) else { throw ActError.noGrant }
        guard g.expMs > now.timeIntervalSince1970 * 1000 else { throw ActError.grantExpired }
        guard case .approve = act else { throw ActError.noScope }
        guard let c = actCertInfo(certJson), c.deviceId == g.deviceId else { throw ActError.noCert }
        let ts = timestamp(now)
        let body = act.bodyJson
        let input = actCardSigningInput(deviceId: g.deviceId, id: id, ts: ts, grantOsig: g.osig, certOsig: c.osig, body: body)
        let sig = try sign(Data(input.utf8))
        return [
            "v": "1", "id": id, "ts": ts, "type": "native.act", "device_id": g.deviceId, "grant": grantJson, "body": body,
            "asig": Base64URL.encode(sig), "cert": certJson,
        ]
    }

    private static func timestamp(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    /// The exact string that is signed (`actSigningInput`).
    public static func actSigningInput(deviceId: String, id: String, ts: String, grantOsig: String, body: String) -> String {
        "talos-act/v1\n\(deviceId)\n\(id)\n\(ts)\n\(grantOsig)\n\(body)"
    }

    /// Builds and signs the frame `POST /api/native/act` takes. The grant travels as the exact string the relay holds. Nothing
    /// is signed for a grant that has run out, a scope it does not carry, a blank Reply or one past the limit.
    public static func signAct(_ act: Act, grantJson: String, id: String, now: Date, key: P256.Signing.PrivateKey) throws -> [String: String] {
        guard let g = grantInfo(grantJson) else { throw ActError.noGrant }
        guard g.expMs > now.timeIntervalSince1970 * 1000 else { throw ActError.grantExpired }
        guard g.scopes.contains(act.scope) else { throw ActError.noScope }
        if case let .reply(_, text) = act {
            if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { throw ActError.empty }
            if text.count > replyMaxChars { throw ActError.tooLong }
        }
        let ts = timestamp(now)
        let body = act.bodyJson
        let input = actSigningInput(deviceId: g.deviceId, id: id, ts: ts, grantOsig: g.osig, body: body)
        let sig = try key.signature(for: Data(input.utf8))
        return [
            "v": "1", "id": id, "ts": ts, "type": "native.act", "device_id": g.deviceId, "grant": grantJson, "body": body,
            "asig": Base64URL.encode(sig.rawRepresentation),
        ]
    }

    /// The JSON the relay parses: `v` is a number, everything else a string.
    public static func wireJson(_ frame: [String: String]) -> Data {
        var obj: [String: Any] = frame
        obj["v"] = 1
        return (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes])) ?? Data()
    }

    // MARK: what the app does with a button press

    /// True when the grant names exactly these two public keys.
    public static func grantNamesKeys(_ grantJson: String, encPub: String, actPub: String) -> Bool {
        guard let json = try? JSONSerialization.jsonObject(with: Data(grantJson.utf8)) as? [String: Any], grantInfo(grantJson) != nil
        else { return false }
        return json["enc_pub"] as? String == encPub && json["act_pub"] as? String == actPub
    }

    /// What the notification on the screen displayed when its button was pressed.
    public struct Shown: Equatable, Sendable {
        public let title: String
        public let subtitle: String
        public let body: String

        public init(title: String, subtitle: String, body: String) {
            self.title = title
            self.subtitle = subtitle
            self.body = body
        }
    }

    /// What a button press hashes for the notification on the screen. Its title must be the fixed "Talos" or this phone's own name for the
    /// pairing named in `talos_from` (`ownName`): then it is hashed as "Talos", the same as the relay, the bridge and the page do. Any
    /// other title is kept as it is, so the hash does not match and the Approve is refused.
    public static func displayed(title: String, subtitle: String, body: String, userInfo: [AnyHashable: Any], ownName: (String) -> String?) -> Shown {
        var ours = title == noticeTitle
        if !ours, let keyId = userInfo[PushCore.fromKey] as? String, let name = ownName(keyId) { ours = title == name }
        return Shown(title: ours ? noticeTitle : title, subtitle: subtitle, body: body)
    }

    /// The action a button press asks for, from what the extension put in `userInfo["talos_rich"]` and the typed text.
    /// nil when the notification does not carry what that button needs (so nothing is signed for a guess). An Approve signs the
    /// hash of what the notification on the screen displayed, `shown`, and only when it is the hash the extension stored: a
    /// push the extension never rewrote can display one card while its data names another, and that press signs nothing.
    public static func act(for action: PushCore.QuickAction, shown: Shown, userInfo: [AnyHashable: Any], userText: String?) -> Act? {
        guard let rich = userInfo[richKey] as? [String: String] else { return nil }
        switch action {
        case .reply:
            guard let thread = rich["t"], let text = userText else { return nil }
            return .reply(threadId: thread, text: text)
        case .approveLow, .approveCard:
            guard let card = rich["c"], let hash = rich["h"], let stored = rich["shown"] else { return nil }
            let seen = shownHash(shown.body, subtitle: shown.subtitle, title: shown.title)
            guard seen == stored else { return nil }
            return .approve(cardId: card, payloadHash: hash, shown: seen)
        }
    }

    /// True when the notification's buttons were made for the pairing the app is on now. A press on a push from another relay, or
    /// one that names no pairing, is refused before any key is read. This only compares names: `pressIsAuthentic` is what proves
    /// the extension made them.
    public static func pressMatchesActiveKey(userInfo: [AnyHashable: Any], activeKeyId: String?) -> Bool {
        guard let activeKeyId, let rich = userInfo[richKey] as? [String: String], let id = rich["r"] else { return false }
        return id == activeKeyId
    }

    // MARK: the MAC on a notification's button data

    /// The HKDF info string of the MAC key.
    static let macInfo = "talos-rich/v1 hmac"
    /// The button data the MAC covers, in this order. `m` itself is not covered.
    static let macFields = ["r", "t", "c", "h", "shown"]

    /// The exact bytes the MAC covers: the ASCII text `talos-rich/v1`, then for each field of `macFields` in order a line break and
    /// `<field>=<UTF-8 byte count>:<value>` (a field that is absent counts as an empty value), all as UTF-8. The byte counts keep
    /// one field's value from running into the next.
    public static func richMacInput(_ rich: [String: String]) -> Data {
        var s = "talos-rich/v1"
        for field in macFields {
            let value = rich[field] ?? ""
            s += "\n\(field)=\(value.utf8.count):\(value)"
        }
        return Data(s.utf8)
    }

    /// HMAC-SHA256 over `richMacInput`, base64url, keyed by HKDF-SHA256(secret: the seal private key's 32 raw bytes, empty salt,
    /// info `talos-rich/v1 hmac`, 32 bytes).
    public static func richMac(_ rich: [String: String], key: P256.KeyAgreement.PrivateKey) -> String {
        Base64URL.encode(Data(HMAC<SHA256>.authenticationCode(for: richMacInput(rich), using: macKey(key))))
    }

    private static func macKey(_ key: P256.KeyAgreement.PrivateKey) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(
            inputKeyMaterial: SymmetricKey(data: key.rawRepresentation), salt: Data(), info: Data(macInfo.utf8), outputByteCount: 32)
    }

    /// True when the button data carries a MAC made with this pairing's seal key over exactly the fields it holds. A missing or
    /// wrong `m` (a push that never went through the extension, or button data changed after it) is false.
    public static func pressIsAuthentic(userInfo: [AnyHashable: Any], sealKey: P256.KeyAgreement.PrivateKey) -> Bool {
        guard let rich = userInfo[richKey] as? [String: String], let m = rich["m"], let tag = Base64URL.decode(m) else { return false }
        return HMAC<SHA256>.isValidAuthenticationCode(tag, authenticating: richMacInput(rich), using: macKey(sealKey))
    }

    public enum Outcome: Equatable, Sendable {
        case done
        /// Worth one more try with the same id (no signal, a busy server).
        case retry
        /// The owner is told, in these words, and nothing more is tried.
        case failed(String)
    }

    static let tookTooLongMessage = "That took too long. Open Talos and try again."
    static let couldNotSendMessage = "Talos couldn't send that. Open Talos and try again."

    /// Whether a refusal's words tell the owner to send again, which is wrong when an earlier try may have arrived.
    static func saysSendAgain(_ message: String) -> Bool { message == tookTooLongMessage || message == couldNotSendMessage }

    /// Whether a request that ended with `error` provably never left the phone: iOS says no connection was made, and none of the
    /// body was sent. The byte count matters because iOS can also report "not connected" when the signal drops mid-request.
    /// A timeout, a dropped connection and any error not listed are unsure, so false.
    public static func neverLeft(error: Error?, bodyBytesSent: Int64) -> Bool {
        guard bodyBytesSent == 0, let code = (error as? URLError)?.code else { return false }
        switch code {
        case .notConnectedToInternet, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .internationalRoamingOff,
             .dataNotAllowed, .callIsActive:
            return true
        default: return false
        }
    }

    /// `status` is the HTTP status (nil when no answer came), `code` the relay's `error` field if it sent one.
    public static func outcome(status: Int?, code: String?) -> Outcome {
        guard let status else { return .retry }
        if (200..<300).contains(status) { return .done }
        if status == 408 || status == 429 || status >= 500 { return .retry }
        switch code ?? "" {
        case "mac_update_needed": return .failed("Update Talos on your Mac to use notification buttons.")
        case "stepup_required", "open_in_app", "card_hash_mismatch": return .failed("This one needs you to open Talos.")
        case "act_stale", "act_future", "expired": return .failed(tookTooLongMessage)
        case "grant_not_current", "device_not_trusted", "scope", "bad_grant", "bad_signature", "bad_act_signature", "grant_mismatch",
             "bad_cert", "cert_mismatch":
            return .failed("Notification buttons need Talos opened once to renew. Open Talos.")
        case "unknown_thread": return .failed("That thread is gone. Open Talos.")
        case "replay": return .failed("That tap was already used. Open Talos to check.")
        default:
            return (code ?? "").hasPrefix("card_")
                ? .failed("That card was already handled or has changed. Open Talos.")
                : .failed(couldNotSendMessage)
        }
    }

    /// Where the frame goes: the relay origin compiled into the build, never anything from the notification.
    public static func actURL(relay: URL) -> URL? {
        guard relay.scheme == "https", relay.host != nil,
              var c = URLComponents(url: relay, resolvingAgainstBaseURL: false) else { return nil }
        c.path = "/api/native/act"; c.query = nil; c.fragment = nil
        return c.url
    }
}
