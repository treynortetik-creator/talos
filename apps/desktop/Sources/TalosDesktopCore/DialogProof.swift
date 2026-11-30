import CryptoKit
import Foundation

/// Needs-you prompts: who may answer. An answer file can be written by any program that runs as the owner, the agent included, so its
/// content is never authority. The Mac presses only after the owner's OWN signature on the tap checks out (the steps are the contract's, in
/// packages/protocol/src/dialog-files.ts `DialogAnswer`), against the Mac's own record of the dialog.
///
/// Where the signer's key comes from is `DeviceKeys.pinnedKey`, one function. It reads devices.json, the bridge's file of paired devices.
/// That file is agent-writable like the rest of the owner's home: the guard on it is the bridge's tripwire (it alerts when the file changes
/// outside the app), not the operating system. A different key source changes that one function.
public enum DeviceKeys {
  private static let alphabet = Array("abcdefghijklmnopqrstuvwxyz234567".utf8)

  /// `d_` and the first 20 characters of the lowercase RFC 4648 base32 (no padding) of SHA-256 of the key's DER SubjectPublicKeyInfo.
  public static func deviceId(of key: P256.Signing.PublicKey) -> String {
    let digest = Array(SHA256.hash(data: key.derRepresentation))
    var out: [UInt8] = []
    var buffer = 0, bits = 0
    for b in digest {
      buffer = (buffer << 8) | Int(b)
      bits += 8
      while bits >= 5 {
        out.append(alphabet[(buffer >> (bits - 5)) & 31])
        bits -= 5
      }
      buffer &= (1 << bits) - 1
    }
    if bits > 0 { out.append(alphabet[(buffer << (5 - bits)) & 31]) }
    return "d_" + String(decoding: out.prefix(20), as: UTF8.self)
  }

  static func base64url(_ s: String) -> Data? {
    var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    guard s.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
    while t.count % 4 != 0 { t += "=" }
    return Data(base64Encoded: t)
  }

  /// A P-256 public key from a JWK's `x` and `y` (base64url, 32 bytes each); nil when they are not a point on the curve.
  public static func publicKey(x: String, y: String) -> P256.Signing.PublicKey? {
    guard let xd = base64url(x), let yd = base64url(y), xd.count == 32, yd.count == 32 else { return nil }
    return try? P256.Signing.PublicKey(x963Representation: Data([4]) + xd + yd)
  }

  /// The key of a device paired and not revoked in devices.json (any object with a `devices` array, as the bridge reads it: `{id, name, pubkey_jwk, pinned_at, revoked_at?}` entries),
  /// and only when it is that id's key. A file that is missing, unreadable, a link, big, or not in that shape has no signer; an id with any
  /// revoked entry (the bridge keeps a tombstone) has none either.
  public static func pinnedKey(_ deviceId: String, devicesPath: String) -> P256.Signing.PublicKey? {
    guard DialogAnswerRequest.isDeviceId(deviceId), case .data(let d) = SmallFile.read(path: devicesPath, maxBytes: 256 * 1024),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
      let devices = root["devices"] as? [[String: Any]]
    else { return nil }
    let mine = devices.filter { $0["id"] as? String == deviceId }
    guard !mine.isEmpty, !mine.contains(where: { $0["revoked_at"] != nil && !($0["revoked_at"] is NSNull) }) else { return nil }
    for e in mine {
      guard let jwk = e["pubkey_jwk"] as? [String: Any], jwk["kty"] as? String == "EC", jwk["crv"] as? String == "P-256",
        let x = jwk["x"] as? String, let y = jwk["y"] as? String, let key = publicKey(x: x, y: y), Self.deviceId(of: key) == deviceId
      else { continue }
      return key
    }
    return nil
  }
}

/// The two steps every owner proof starts with, whatever it proves (a dialog answer here, a restart request in `RestartProofCheck`): the
/// signer is a device pinned in devices.json (`pinnedKey`), and its `talos-owner/v1` P-256 signature is over exactly `signed`, the bytes
/// whose SHA-256 the device signed (packages/protocol owner-sig.ts). What was signed is each caller's own check.
public enum OwnerSignature {
  public enum Failure: Equatable, Sendable {
    /// Not a device paired and not revoked, or the key is not that id's.
    case device
    /// Not a 64-byte raw signature, or not one by that key over these bytes.
    case signature
  }

  /// nil when both steps pass. Never throws.
  public static func check(signed: Data, osig: String, deviceId: String, pinnedKey: (String) -> P256.Signing.PublicKey?) -> Failure? {
    guard let key = pinnedKey(deviceId), DeviceKeys.deviceId(of: key) == deviceId else { return .device }
    let digest = SHA256.hash(data: signed).map { String(format: "%02x", $0) }.joined()
    guard let raw = DeviceKeys.base64url(osig), raw.count == 64, let sig = try? P256.Signing.ECDSASignature(rawRepresentation: raw),
      key.isValidSignature(sig, for: Data("talos-owner/v1\n\(deviceId)\n\(digest)".utf8))
    else { return .signature }
    return nil
  }
}

public enum DialogProofCheck {
  /// What the Mac itself recorded of the dialog on a pane (never re-read from workers.json, which anyone can write).
  public struct Pane: Equatable, Sendable {
    public var thread: String
    public var dialogId: String
    public var kind: DialogReader.Kind
    public var subject: String?
    public var options: [String]
    /// Main's development-channels dialog: which pieces of the start command changed, as the Mac itself recorded them. The signed card must say the
    /// same (a `main_dialog` rewritten in workers.json to hide a change does not match what the Mac knows). nil for every other dialog.
    public var launchChanged: [String]?
    /// A question's free-text option, as the Mac itself recorded it. The signed card must say the same, and only an answer that chose this
    /// option carries a text (`DialogProofCheck.signedText`).
    public var freeText: Int?
    /// Several questions at once, as the Mac itself recorded them. The signed card must carry exactly these, and the answer one choice per tab.
    public var questions: [AskedTab]?
    public init(
      thread: String, dialogId: String, kind: DialogReader.Kind, subject: String?, options: [String], launchChanged: [String]? = nil, freeText: Int? = nil,
      questions: [AskedTab]? = nil
    ) {
      self.questions = questions
      self.freeText = freeText
      self.launchChanged = launchChanged
      self.thread = thread
      self.dialogId = dialogId
      self.kind = kind
      self.subject = subject
      self.options = options
    }
  }

  public struct Env {
    public var pinnedKey: (String) -> P256.Signing.PublicKey?
    public var nowMs: Double
    public var pane: Pane
    /// The Mac already pressed something for this dialog id.
    public var alreadyPressed = false
    /// The label the screen shows now at an option's place; nil skips the screen check (the key loop makes it again, key by key).
    public var screenLabel: ((Int) -> String?)?
    public init(pinnedKey: @escaping (String) -> P256.Signing.PublicKey?, nowMs: Double, pane: Pane, alreadyPressed: Bool = false, screenLabel: ((Int) -> String?)? = nil) {
      self.pinnedKey = pinnedKey
      self.nowMs = nowMs
      self.pane = pane
      self.alreadyPressed = alreadyPressed
      self.screenLabel = screenLabel
    }
  }

  public enum Verdict: Equatable, Sendable {
    /// Every step passed. `choice` and `label` are the signed choice and its label from the Mac's own record; nil for a login dialog.
    case ok(choice: Int?, label: String?, deviceId: String)
    /// Nothing is pressed. `step` is the contract's step that failed (0: not for this pane).
    case no(reason: DialogResult.Reason, step: Int)
  }

  static let maxAgeMs: Double = 15 * 60_000
  static let maxFutureMs: Double = 2 * 60_000

  public static func verify(_ a: DialogAnswerRequest, env: Env) -> Verdict {
    let proof = a.proof
    func no(_ step: Int, _ reason: DialogResult.Reason = .unverified) -> Verdict { .no(reason: reason, step: step) }
    guard ExactText.equal(a.dialogId, env.pane.dialogId) else { return no(0) }
    // 1: a device paired and not revoked, and its key is that device's; 2: the owner's signature over the exact text
    switch OwnerSignature.check(signed: Data(proof.signed.utf8), osig: proof.osig, deviceId: proof.deviceId, pinnedKey: env.pinnedKey) {
    case .device?: return no(1)
    case .signature?: return no(2)
    case nil: break
    }
    // 3: what was signed
    guard let signed = object(proof.signed), signed["type"] as? String == "card.resolve", signed["action"] as? String == "primary",
      signed["edited"] == nil, signed["device_id"] as? String == proof.deviceId
    else { return no(3) }
    var choice: Int?
    if let c = signed["choice"] {
      guard let i = JSONValue.int(c), (0...5).contains(i) else { return no(3) }
      choice = i
    }
    // several questions: one answer per tab in `answers`, and no `choice` or `text` of the frame's own; any other dialog has no `answers`
    if let tabs = env.pane.questions {
      guard choice == nil, signed["text"] == nil, answers(signed["answers"], for: tabs) != nil else { return no(3) }
    } else if signed["answers"] != nil {
      return no(3)
    }
    // the text of a free-text answer is IN the signed frame (`text`): only the option the Mac recorded as free text takes one, and it must
    // be there. A frame with a text for any other option, or none for this one, is nothing.
    if let t = signed["text"] {
      guard let c = choice, c == env.pane.freeText, let text = t as? String, PaneSelect.cleanAnswerText(text) == text else { return no(3) }
    } else if let c = choice, c == env.pane.freeText {
      return no(3)
    }
    guard let ts = (signed["ts"] as? String).flatMap(ISOTime.parse).map({ $0 * 1000 }), env.nowMs - ts <= maxAgeMs, ts - env.nowMs <= maxFutureMs
    else { return no(3) }
    // 4: the card that was shown is the dialog on the pane
    guard "sha256:" + hex(proof.binding) == signed["payload_hash"] as? String, let binding = object(proof.binding),
      binding["kind"] as? String == "dialog", binding["id"] as? String == signed["card_id"] as? String, binding["id"] is String,
      binding["thread_id"] as? String == env.pane.thread, let payload = binding["payload"] as? [String: Any],
      payload["thread"] as? String == env.pane.thread, ExactText.equal(payload["dialog_id"] as? String, env.pane.dialogId),
      payload["dialog_kind"] as? String == env.pane.kind.rawValue, sameSubject(payload["subject"], env.pane.subject),
      payload["options"] as? [String] != nil, ExactText.equal(payload["options"] as? [String] ?? [], env.pane.options),
      sameLaunchChanged(payload["launch_changed"], env.pane.launchChanged), sameFreeText(payload["free_text"], env.pane.freeText),
      sameQuestions(payload["questions"], env.pane.questions)
    else { return no(4) }
    // 5: the option, on the screen now, once
    var label: String?
    if env.pane.questions != nil {
      guard a.action == .answers else { return no(5) }
    } else if env.pane.kind == .login {
      guard choice == nil, a.action == .open else { return no(5) }
    } else {
      guard let c = choice, c < env.pane.options.count else { return no(5) }
      label = env.pane.options[c]
    }
    if env.alreadyPressed { return no(5, .alreadyAnswered) }
    if let c = choice, let label, let screen = env.screenLabel, screen(c) != label { return no(5, .screenChanged) }
    return .ok(choice: choice, label: label, deviceId: proof.deviceId)
  }

  /// The signed `answers`: exactly one per tab, an option of that tab, with words exactly when it is the tab's free-text option. nil otherwise.
  private static func answers(_ v: Any?, for tabs: [AskedTab]) -> [TabAnswer]? {
    guard let list = v as? [[String: Any]], list.count == tabs.count else { return nil }
    var out: [TabAnswer] = []
    for (a, tab) in zip(list, tabs) {
      guard Set(a.keys).isSubset(of: ["choice", "text"]), let c = JSONValue.int(a["choice"]), tab.options.indices.contains(c) else { return nil }
      if c == tab.free_text {
        guard let t = a["text"] as? String, PaneSelect.cleanAnswerText(t) == t else { return nil }
        out.append(TabAnswer(choice: c, text: t))
      } else {
        guard a["text"] == nil else { return nil }
        out.append(TabAnswer(choice: c))
      }
    }
    return out
  }

  /// The answers a verified several-questions tap carries. Call it only after `verify` said ok.
  public static func signedAnswers(_ a: DialogAnswerRequest, for tabs: [AskedTab]) -> [TabAnswer]? { answers(object(a.proof.signed)?["answers"], for: tabs) }

  private static func sameQuestions(_ v: Any?, _ mine: [AskedTab]?) -> Bool {
    guard let mine else { return v == nil }
    guard let list = v as? [[String: Any]], list.count == mine.count else { return false }
    return zip(list, mine).allSatisfy { q, m in
      Set(q.keys).isSubset(of: ["header", "question", "options", "free_text", "text_max"]) && sameFreeText(q["text_max"], m.text_max) && ExactText.equal(q["header"] as? String, m.header)
        && ExactText.equal(q["question"] as? String, m.question) && q["options"] as? [String] != nil
        && ExactText.equal(q["options"] as? [String] ?? [], m.options) && sameFreeText(q["free_text"], m.free_text)
    }
  }

  private static func sameFreeText(_ v: Any?, _ mine: Int?) -> Bool {
    guard let mine else { return v == nil || v is NSNull }
    return JSONValue.int(v) == mine
  }

  /// The text a verified answer carries (the owner's own signed words); nil when it carries none. Call it only after `verify` said ok: the
  /// signature has then covered these bytes.
  public static func signedText(_ a: DialogAnswerRequest) -> String? {
    guard let d = a.proof.signed.data(using: .utf8), let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any] else { return nil }
    return o["text"] as? String
  }

  private static func sameLaunchChanged(_ v: Any?, _ mine: [String]?) -> Bool {
    guard let mine else { return v == nil }
    guard let list = v as? [String] else { return false }
    return ExactText.equal(list, mine)
  }

  private static func sameSubject(_ v: Any?, _ mine: String?) -> Bool {
    guard let mine else { return v is NSNull }
    return ExactText.equal(v as? String, mine)
  }

  private static func hex(_ s: String) -> String { SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined() }

  private static func object(_ s: String) -> [String: Any]? { (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any] }
}
