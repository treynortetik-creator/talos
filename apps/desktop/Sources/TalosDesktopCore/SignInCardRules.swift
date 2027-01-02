import CryptoKit
import Foundation

/// The sign-in card, the Mac's half of the shared rules (docs/OPTION-C.md "Signing in from the phone"): the files, which links and
/// codes are taken, and the check of the owner's signed Send. The Swift twin of packages/protocol/src/signin-rules.ts and
/// signin-card.ts; both sides are tested against packages/protocol/fixtures/signin/vectors.json. The flow that runs the login is
/// `PhoneSignIn` in TalosSupervisor. Nothing here prints or returns a code except a verdict that accepts it.
public enum SignInRules {
  public static let stateFile = "signin.json"
  public static let answerFile = "signin-answer.json"
  public static let appFile = "signin-app.json"
  /// The bridge rewrites signin-app.json every few seconds; older than this, nobody can take the code on a phone.
  public static let appFreshMs: Double = 30_000
  /// A signin.json older than this proves nothing (`SIGNIN_STATE_FRESH_MS`).
  public static let stateFreshMs: Double = 15_000
  /// How long the bridge waits to hear what came of a code (`SIGNIN_RESULT_WAIT_MS`).
  public static let resultWaitMs: Double = 120_000
  public static let fileMaxBytes = 8192
  public static let answerMaxBytes = 32 * 1024
  public static let codeField = "code"
  public static let urlMax = 2000
  public static let codeMax = 512

  /// Claude Code's own sign-in pages, each as exact host and path.
  public static let pages = [
    "claude.ai/oauth/authorize",
    "claude.com/cai/oauth/authorize",
    "platform.claude.com/oauth/authorize",
    "console.anthropic.com/oauth/authorize",
  ]

  /// An https link to one of `pages`, written plainly: printable ASCII, no backslash, no user, password or other port, the host and
  /// path as listed, then nothing, a query or a fragment. The TypeScript check parses the URL first, so it also takes a few odd
  /// spellings of the same pages (dot segments that resolve back to them); this one refuses those. Never looser.
  public static func urlAllowed(_ s: String) -> Bool {
    guard s.utf16.count <= urlMax, s.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7f && $0 != "\\" }) else { return false }
    let scheme = "https://"
    guard s.count > scheme.count, s.prefix(scheme.count).lowercased() == scheme else { return false }
    let rest = s.dropFirst(scheme.count)
    let end = rest.firstIndex(where: { $0 == "?" || $0 == "#" }) ?? rest.endIndex
    let place = rest[..<end]
    guard let slash = place.firstIndex(of: "/") else { return false }
    var host = place[..<slash].lowercased()
    if host.hasSuffix(":443") { host.removeLast(4) }
    return pages.contains(host + place[slash...])
  }

  /// What JavaScript's `trim` and `\s` take as white space.
  private static func isSpace(_ s: Unicode.Scalar) -> Bool {
    switch s.value {
    case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: return true
    default: return false
    }
  }

  /// The code as it may be typed into the login: trimmed, one run of printable characters (no space, no control, hidden or
  /// direction-changing character, so no other key can ride along), at most `codeMax`. Nil when it is not that.
  public static func cleanCode(_ code: String) -> String? {
    var u = Substring(code).unicodeScalars
    while let f = u.first, isSpace(f) { u.removeFirst() }
    while let l = u.last, isSpace(l) { u.removeLast() }
    let t = String(String.UnicodeScalarView(u))
    guard !t.isEmpty, t.utf16.count <= codeMax, !t.unicodeScalars.contains(where: isSpace), !DialogVisibleText.hides(t) else { return nil }
    return t
  }

  public enum Verdict: Equatable, Sendable, CustomStringConvertible {
    case ok(code: String, deviceId: String)
    /// Nothing is typed. The reason is the TypeScript check's own words, and never holds the code.
    case refused(String)

    public var code: String? { if case .ok(let c, _) = self { return c } else { return nil } }
    public var why: String? { if case .refused(let w) = self { return w } else { return nil } }
    /// Never the code.
    public var description: String { why.map { "refused: \($0)" } ?? "ok" }
  }

  /// The check of signin-answer.json before the code goes in (`verifySignInAnswer`, same steps in the same order): a paired device
  /// signed an edited Send of the card that carries the waiting prompt's id and link, recently, and the code is that edit.
  public static func verify(
    _ answer: SignInAnswer?, prompt: SignInPrompt, nowMs: Double, pinnedKey: (String) -> P256.Signing.PublicKey?
  ) -> Verdict {
    func no(_ why: String) -> Verdict { .refused(why) }
    guard let answer else { return no("not a sign-in answer") }
    let proof = answer.proof
    guard ExactText.equal(answer.signinId, prompt.id) else { return no("not the sign-in waiting now") }
    switch OwnerSignature.check(signed: Data(proof.signed.utf8), osig: proof.osig, deviceId: proof.deviceId, pinnedKey: pinnedKey) {
    case .device?: return no(pinnedKey(proof.deviceId) == nil ? "device is not paired" : "the pinned key is not that device")
    case .signature?: return no("signature does not verify")
    case nil: break
    }
    guard let signed = object(proof.signed) else { return no("unreadable") }
    guard exact(signed["type"], "card.resolve"), exact(signed["action"], "primary") else { return no("not a primary card.resolve") }
    guard exact(signed["device_id"], proof.deviceId) else { return no("signed by another device than the proof names") }
    guard let ts = (signed["ts"] as? String).flatMap(ISOTime.parse).map({ $0 * 1000 }), nowMs - ts <= DialogProofCheck.maxAgeMs,
      ts - nowMs <= DialogProofCheck.maxFutureMs
    else { return no("the tap is too old or from the future") }
    guard exact(signed["payload_hash"], "sha256:" + SpecHash.hex(Data(proof.binding.utf8))) else {
      return no("binding is not the card that was signed")
    }
    guard let binding = object(proof.binding) else { return no("unreadable") }
    guard exact(binding["kind"], "dialog"), let cardId = signed["card_id"] as? String, exact(binding["id"], cardId) else {
      return no("binding is not this card")
    }
    guard let p = binding["payload"] as? [String: Any], exact(p["dialog_kind"], "login"), let thread = binding["thread_id"] as? String,
      exact(p["thread"], thread)
    else { return no("not a sign-in card") }
    guard exact(p["dialog_id"], prompt.id), exact(p["signin_url"], prompt.url) else { return no("the card is not the sign-in waiting now") }
    guard let edited = signed["edited"] as? [String: Any], edited["body"] == nil, let fields = edited["fields"] as? [Any], fields.count == 1,
      let field = fields[0] as? [String: Any], exact(field["key"], codeField), let value = field["value"] as? String
    else { return no("the tap does not carry one code") }
    guard binding["fields"] is [Any] else { return no("binding has no fields") }
    guard let wanted = editedHash(binding: proof.binding, code: value) else { return no("unreadable") }
    guard exact(signed["edited_hash"], wanted) else { return no("edited_hash does not match the code") }
    guard let clean = cleanCode(value), ExactText.equal(clean, value) else { return no("not a sign-in code") }
    return .ok(code: value, deviceId: proof.deviceId)
  }

  /// `payloadHash(applyCardEdits(binding, {fields: [{key: 'code', value}]}))`: only an editable field with that key takes the value.
  public static func editedHash(binding: String, code: String) -> String? {
    guard case .object(var members) = try? SpecJSON.parse(Data(binding.utf8)) else { return nil }
    let fieldsKey = Array("fields".utf16)
    guard let i = members.lastIndex(where: { $0.key == fieldsKey }), case .array(let fields) = members[i].value else { return nil }
    members[i].value = .array(
      fields.map { f in
        guard case .object(var m) = f else { return f }
        func last(_ k: String) -> SpecJSON? { m.last(where: { $0.key == Array(k.utf16) })?.value }
        guard last("editable") == .bool(true), last("key") == .str(codeField) else { return f }
        m.append(.init("value", .str(code)))  // the last of a repeated key wins, in JCS as in JSON.parse
        return .object(m)
      })
    return try? SpecHash.hash(.object(members))
  }

  static func object(_ s: String) -> [String: Any]? { (try? JSONSerialization.jsonObject(with: Data(s.utf8))) as? [String: Any] }

  private static func exact(_ v: Any?, _ want: String) -> Bool { ExactText.equal(v as? String, want) }

  static func isId(_ s: String, _ range: ClosedRange<Int>) -> Bool {
    let u = s.utf8
    return range.contains(u.count)
      && u.allSatisfy { ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x41 && $0 <= 0x5a) || ($0 >= 0x61 && $0 <= 0x7a) || $0 == 0x5f || $0 == 0x2d }
  }
}

/// The login waiting for a code, as signin.json publishes it. A new login is a new id, so an old tap applies to nothing.
public struct SignInPrompt: Equatable, Sendable {
  public var id: String
  public var url: String
  /// The first signed-out thread, or nil (the card then goes to the default thread).
  public var thread: String?
  /// The code before this one was refused.
  public var retry: Bool
  public var expiresAt: String
  public init(id: String, url: String, thread: String?, retry: Bool, expiresAt: String) {
    self.id = id
    self.url = url
    self.thread = thread
    self.retry = retry
    self.expiresAt = expiresAt
  }
}

public enum SignInOutcome: String, Sendable {
  case signedIn = "signed_in"
  case wrongCode = "wrong_code"
  case unverified
  case notTaken = "not_taken"
  case ended
}

/// signin.json (`SignInFile`).
public struct SignInStateFile: Equatable, Sendable {
  public struct Last: Equatable, Sendable {
    public var id: String
    public var outcome: SignInOutcome
    /// With `unverified` or `notTaken`: the sha256 of that answer's signed text, so it is never read as being about another one.
    public var answer: String?
    public init(id: String, outcome: SignInOutcome, answer: String? = nil) {
      self.id = id
      self.outcome = outcome
      self.answer = answer
    }
  }

  public var at: String
  public var prompt: SignInPrompt?
  public var last: Last?
  public init(at: String, prompt: SignInPrompt? = nil, last: Last? = nil) {
    self.at = at
    self.prompt = prompt
    self.last = last
  }

  /// The link the signin.json under `home` is about, while it is fresh; nil when it tells of none, is old or can't be read.
  public static func freshId(home: String, nowMs: Double) -> String? {
    guard case .data(let d) = SmallFile.read(path: home + "/" + SignInRules.stateFile, maxBytes: SignInRules.fileMaxBytes),
      let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let at = (o["at"] as? String).flatMap(ISOTime.parse),
      abs(nowMs - at * 1000) <= SignInRules.stateFreshMs
    else { return nil }
    return ((o["prompt"] ?? o["last"]) as? [String: Any])?["id"] as? String
  }

  public func encoded() throws -> Data {
    var o: [String: Any] = ["v": 1, "at": at]
    if let p = prompt {
      // `thread` is always there, null when there is none
      o["prompt"] = ["id": p.id, "url": p.url, "thread": p.thread.map { $0 as Any } ?? NSNull(), "retry": p.retry, "expires_at": p.expiresAt]
    }
    if let l = last {
      var m: [String: Any] = ["id": l.id, "outcome": l.outcome.rawValue]
      if let a = l.answer { m["answer"] = a }
      o["last"] = m
    }
    return try JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])
  }
}

/// signin-app.json (`SignInAppFile`, strict): the bridge writes it while the app it talks through can draw the code box.
public struct SignInAppFile: Equatable, Sendable {
  public var atMs: Double
  /// When the bridge last received a signed message from the owner.
  public var ownerAtMs: Double?
  /// The id of the link whose card has gone out and is not over.
  public var posted: String?

  public static func parse(_ data: Data) -> SignInAppFile? {
    guard data.count <= SignInRules.fileMaxBytes, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      Set(o.keys).isSubset(of: ["v", "at", "owner_at", "posted"]), JSONValue.int(o["v"]) == 1,
      let at = (o["at"] as? String).flatMap(ISOTime.parse)
    else { return nil }
    var out = SignInAppFile(atMs: at * 1000)
    if let v = o["owner_at"] {
      guard let t = (v as? String).flatMap(ISOTime.parse) else { return nil }
      out.ownerAtMs = t * 1000
    }
    if let v = o["posted"] {
      guard let id = v as? String, SignInRules.isId(id, 22...64) else { return nil }
      out.posted = id
    }
    return out
  }

  /// The file under `home`, read like untrusted text: a regular file, no link, capped, strict fields.
  public static func read(home: String) -> SignInAppFile? {
    guard case .data(let d) = SmallFile.read(path: home + "/" + SignInRules.appFile, maxBytes: SignInRules.fileMaxBytes) else { return nil }
    return parse(d)
  }

  public func isFresh(nowMs: Double) -> Bool { abs(nowMs - atMs) <= SignInRules.appFreshMs }
}

/// signin-answer.json (`SignInAnswerFile`, strict). The code is only inside `proof.signed`, the text the owner's device signed.
public struct SignInAnswer: Equatable, Sendable, CustomStringConvertible {
  public var signinId: String
  public var proof: DialogProof

  /// Never the signed text.
  public var description: String { "SignInAnswer(\(signinId))" }

  public static func parse(_ data: Data) -> SignInAnswer? {
    guard data.count <= SignInRules.answerMaxBytes, let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
      Set(o.keys) == ["v", "signin_id", "at", "proof"], JSONValue.int(o["v"]) == 1,
      let id = o["signin_id"] as? String, SignInRules.isId(id, 22...64), (o["at"] as? String).flatMap(ISOTime.parse) != nil,
      let p = o["proof"] as? [String: Any], Set(p.keys) == ["signed", "osig", "device_id", "binding"],
      let signed = p["signed"] as? String, (1...8192).contains(signed.utf16.count),
      let osig = p["osig"] as? String, SignInRules.isId(osig, 86...86),
      let device = p["device_id"] as? String, DialogAnswerRequest.isDeviceId(device),
      let binding = p["binding"] as? String, (1...12288).contains(binding.utf16.count)
    else { return nil }
    return SignInAnswer(signinId: id, proof: DialogProof(signed: signed, osig: osig, deviceId: device, binding: binding))
  }

  /// The answer for the link `id`, renamed aside and removed (it holds the code). Any other stays, for the helper's desk or the bridge,
  /// and `found` is false. One that can't be read is removed once the bridge has stopped waiting for it.
  public static func take(home: String, id: String?, nowMs: Double) -> (found: Bool, answer: SignInAnswer?) {
    let path = home + "/" + SignInRules.answerFile
    let taken = path + ".taken"
    func read(_ p: String) -> SignInAnswer? {
      guard case .data(let d) = SmallFile.read(path: p, maxBytes: SignInRules.answerMaxBytes) else { return nil }
      return parse(d)
    }
    func mine(_ a: SignInAnswer) -> Bool { id.map { ExactText.equal(a.signinId, $0) } ?? false }
    var st = stat()
    guard lstat(path, &st) == 0 else { return (false, nil) }
    let written = Double(st.st_mtimespec.tv_sec) * 1000
    guard read(path).map(mine) ?? (abs(nowMs - written) > SignInRules.resultWaitMs), rename(path, taken) == 0 else { return (false, nil) }
    let answer = read(taken)
    // another answer came in between the look and the rename: it goes back
    if let answer, !mine(answer) {
      _ = rename(taken, path)
      return (false, nil)
    }
    try? FileManager.default.removeItem(atPath: taken)
    return (true, answer)
  }
}

/// What the phone sign-in reads off the login's screen: the first link to one of the sign-in pages, whether it waits for a pasted code,
/// and whether it said it did not take one. (`ClaudeLoginScreen` is the Mac window's own, looser look.)
public struct SignInScreen: Equatable, Sendable, CustomStringConvertible {
  public var url: String?
  public var wantsCode: Bool
  public var rejected: Bool
  public init(url: String? = nil, wantsCode: Bool = false, rejected: Bool = false) {
    self.url = url
    self.wantsCode = wantsCode
    self.rejected = rejected
  }

  /// The link's query carries one-time values, so a log line or a test failure shows none of it.
  public var description: String { "SignInScreen(link: \(url != nil), wantsCode: \(wantsCode), rejected: \(rejected))" }

  private static let refusals = [
    "invalid code", "invalid authorization code", "oauth error", "login failed", "authentication failed", "code not accepted",
    "code was not accepted", "code expired", "code was expired",
  ]

  public static func parse(rows: [String]) -> SignInScreen {
    var out = SignInScreen()
    for row in rows {
      let low = row.lowercased()
      if low.contains("paste code here") { out.wantsCode = true }
      if refusals.contains(where: low.contains) { out.rejected = true }
      guard out.url == nil else { continue }
      var rest = Substring(row)
      // each whole `http(s)://` run, as the TypeScript parser takes them: a link inside another link is never lifted out of it
      while let r = rest.range(of: "https?://", options: .regularExpression) {
        var end = r.upperBound
        while end < rest.endIndex, !rest[end].isWhitespace, !"<>\"'".contains(rest[end]) { end = rest.index(after: end) }
        var cand = String(rest[r.lowerBound..<end])
        while let last = cand.last, ".,;:!?)]}".contains(last) { cand.removeLast() }
        if SignInRules.urlAllowed(cand) {
          out.url = cand
          break
        }
        rest = rest[end...]
      }
    }
    return out
  }
}
