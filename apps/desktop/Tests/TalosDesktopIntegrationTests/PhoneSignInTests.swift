import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// A signed-out thread session, signed in from the phone (docs/OPTION-C.md "Signing in from the phone"): the Mac's `PhoneSignIn` against the FAKE
/// `claude auth login` on a real pty (`FakeTools`), and in the first test against a real private tmux worker. The real `claude` is never run. The
/// test plays the bridge: it writes signin-app.json and signin-answer.json, signed with the committed test device key.
private final class FakeClock: @unchecked Sendable {
  private let lock = NSLock()
  private var t: Double = 1000
  var now: Double { lock.withLock { t } }
  func advance(_ s: Double) { lock.withLock { t += s } }
}

private final class Lines: @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String] = []
  func add(_ s: String) { lock.withLock { items.append(s) } }
  var all: [String] { lock.withLock { items } }
  func count(_ prefix: String) -> Int { all.filter { $0.hasPrefix(prefix) }.count }
}

/// The bridge and the owner's phone, as far as the Mac sees them: three files in the Talos home and one paired device.
private struct Phone {
  let home: String
  static let code = "GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#state-part-that-makes-it-longer-than-120-characters-0123456789"

  static func testKey() throws -> (id: String, jwk: [String: Any], key: P256.Signing.PrivateKey) {
    let o = try SignInFixtures.json("test-device-key.json")
    let jwk = try #require(o["privateJwk"] as? [String: Any])
    var d = try #require(jwk["d"] as? String).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    while d.count % 4 != 0 { d += "=" }
    let key = try P256.Signing.PrivateKey(rawRepresentation: try #require(Data(base64Encoded: d)))
    return (try #require(o["deviceId"] as? String), try #require(o["publicJwk"] as? [String: Any]), key)
  }

  func pair() throws {
    let k = try Self.testKey()
    let d = try JSONSerialization.data(withJSONObject: ["devices": [["id": k.id, "name": "Alex's phone", "pubkey_jwk": k.jwk]]])
    try d.write(to: URL(fileURLWithPath: home + "/devices.json"))
  }

  func app(at: Double = Date().timeIntervalSince1970, ownerAt: Double? = nil, posted: String? = nil) throws {
    var o: [String: Any] = ["v": 1, "at": ISOTime.string(at)]
    if let ownerAt { o["owner_at"] = ISOTime.string(ownerAt) }
    if let posted { o["posted"] = posted }
    try AtomicFile.write(try JSONSerialization.data(withJSONObject: o), to: home + "/signin-app.json", mode: 0o600)
  }

  var stateText: String { (try? String(contentsOfFile: home + "/signin.json", encoding: .utf8)) ?? "" }
  var state: [String: Any] { ((try? JSONSerialization.jsonObject(with: Data(stateText.utf8))) as? [String: Any]) ?? [:] }
  var prompt: [String: Any]? { state["prompt"] as? [String: Any] }
  var last: [String: Any]? { state["last"] as? [String: Any] }

  private static func jcs(_ o: [String: Any]) throws -> String {
    try JCS.text(try SpecJSON.parse(try JSONSerialization.data(withJSONObject: o)))
  }

  /// The owner's Send on the card of `prompt`, as the bridge hands it over. Returns the signed text's sha256.
  @discardableResult
  func send(_ prompt: [String: Any], code: String = Phone.code, tamper: Bool = false) throws -> String {
    let k = try Self.testKey()
    let id = try #require(prompt["id"] as? String)
    let thread = prompt["thread"] as? String ?? "general"
    let cardId = "c_01HZZZZZZZZZZZZZZZZZZZZZZZ"
    let binding = try Self.jcs([
      "id": cardId, "thread_id": thread, "kind": "dialog", "title": "Claude needs you to sign in",
      "fields": [["key": "code", "label": "Sign-in code", "value": "", "editable": true, "multiline": false]],
      "payload": [
        "dialog_id": id, "thread": thread, "dialog_kind": "login", "subject": NSNull(), "options": [String](),
        "signin_url": try #require(prompt["url"] as? String), "expires_at": try #require(prompt["expires_at"] as? String),
      ],
    ])
    let signed = try Self.jcs([
      "v": 1, "type": "card.resolve", "id": "01HZZZZZZZZZZZZZZZZZZZZZZZ", "ts": ISOTime.string(Date().timeIntervalSince1970),
      "card_id": cardId, "action": "primary", "payload_hash": "sha256:" + SpecHash.hex(Data(binding.utf8)),
      "edited": ["fields": [["key": "code", "value": code]]],
      "edited_hash": try #require(SignInRules.editedHash(binding: binding, code: code)), "device_id": k.id,
    ])
    let digest = SpecHash.hex(Data(signed.utf8))
    let sig = try k.key.signature(for: Data("talos-owner/v1\n\(k.id)\n\(digest)".utf8)).rawRepresentation
    let osig = sig.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
    let answer: [String: Any] = [
      "v": 1, "signin_id": id, "at": ISOTime.string(Date().timeIntervalSince1970),
      "proof": ["signed": signed, "osig": tamper ? String(repeating: "A", count: 86) : osig, "device_id": k.id, "binding": binding],
    ]
    try AtomicFile.write(try JSONSerialization.data(withJSONObject: answer), to: home + "/signin-answer.json", mode: 0o600)
    return digest
  }
}

private enum SignInFixtures {
  static func json(_ name: String) throws -> [String: Any] {
    var u = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { u.deleteLastPathComponent() }
    let d = try Data(contentsOf: u.appendingPathComponent("packages/protocol/fixtures/" + name))
    return try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }
}

/// A `PhoneSignIn` of its own, with no worker behind it: one thread says it is signed out until the test says otherwise.
private final class SignInRig {
  let tools: FakeTools
  let home: String
  let phone: Phone
  let clock = FakeClock()
  let audit = Lines()
  let restarted = Lines()
  var signIn: PhoneSignIn!

  private let tweak: (inout PhoneSignIn.Deps) -> Void

  init(
    login: String, extra: [String: String] = [:], timings: PhoneSignIn.Timings = PhoneSignIn.Timings(),
    tweak: @escaping (inout PhoneSignIn.Deps) -> Void = { _ in }
  ) throws {
    self.tweak = tweak
    tools = try FakeTools()
    home = tools.dir + "/home"
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    phone = Phone(home: home)
    try phone.pair()
    let env = tools.env.merging(["FAKE_LOGIN": login, "FAKE_GOODCODE": Phone.code].merging(extra) { _, b in b }) { _, b in b }
    make(env: env, timings: timings)
  }

  func make(env: [String: String], timings: PhoneSignIn.Timings) {
    let claude = tools.claude
    let restarted = self.restarted
    var d = PhoneSignIn.Deps(
      home: home, login: { ClaudeLoginSession(claude: claude, env: env) },
      status: { ClaudeSignIn.check(claude: claude, env: env, timeout: 30) }, signedOutThreads: { ["trip"] },
      restartThread: { restarted.add($0) })
    let audit = self.audit
    let clock = self.clock
    d.audit = { audit.add($0) }
    d.awake = { clock.now }
    d.active = { true }
    tweak(&d)
    signIn = PhoneSignIn(d, timings: timings)
  }

  /// Ticks until `done`, keeping the bridge's file fresh. The fake login is a real process, so this waits for it.
  @discardableResult
  func until(_ what: String, timeout: Double = 60, ownerAt: Double? = nil, _ done: () -> Bool) -> Bool {
    let ok = waitUntil(timeout: timeout) {
      try? phone.app(ownerAt: ownerAt)
      signIn.tickOnce()
      return done()
    }
    #expect(ok, "never: \(what); audit: \(audit.all)")
    return ok
  }

  var starts: Int { tools.read("login-starts").split(separator: "\n").count }

  func end() {
    signIn.stop()
    tools.remove()
  }
}

@Suite("Phone sign-in on the Mac")
struct PhoneSignInTests {
  @Test func aSignedOutThreadSessionGetsTheCardAndTheSignedCodeFinishesTheSignIn() throws {
    let tools = try FakeTools()
    defer { tools.remove() }
    let rig = try WorkerRig(scenario: "worker-signin.sh", extraEnv: ["FAKE_AUTH_OK": tools.dir + "/auth-ok"])
    defer { rig.teardown() }
    let phone = Phone(home: rig.talosHome)
    try phone.pair()
    let env = tools.env.merging(["FAKE_LOGIN": "pasteburst", "FAKE_GOODCODE": Phone.code]) { _, b in b }
    let claude = tools.claude
    let audit = Lines()
    let posts = Lines()
    rig.mgr.postNotice = { _, text in
      posts.add(text)
      return .sent
    }
    // the live wiring (who is signed out, the restart, whether this copy runs the workers); only the claude is the fake
    var deps = rig.mgr.phoneSignInDeps()
    deps.login = { ClaudeLoginSession(claude: claude, env: env) }
    deps.status = { ClaudeSignIn.check(claude: claude, env: env, timeout: 30) }
    deps.audit = { audit.add($0) }
    rig.mgr.attachPhoneSignIn(deps)
    let signIn = try #require(rig.mgr.phoneSignIn)
    defer { signIn.stop() }

    func step(_ what: String, posted: Bool = false, _ done: () -> Bool) {
      let ok = waitUntil(timeout: 90) {
        try? phone.app(posted: posted ? phone.prompt?["id"] as? String : nil)
        rig.mgr.tickOnce()
        signIn.tickOnce()
        return done()
      }
      #expect(ok, "never: \(what); \(rig.why("trip")); audit: \(audit.all)")
    }

    try phone.app()
    rig.firstTick()
    try rig.wake("trip")
    step("the sign-in link is published") { phone.prompt != nil }
    let prompt = try #require(phone.prompt)
    #expect(prompt["url"] as? String == "https://claude.ai/oauth/authorize?code=true&client_id=abc&state=SECRETSTATE")
    #expect(prompt["thread"] as? String == "trip")
    #expect(prompt["retry"] as? Bool == false)
    var st = stat()
    #expect(lstat(rig.talosHome + "/signin.json", &st) == 0 && st.st_mode & 0o777 == 0o600)
    #expect(signIn.cardState() == .coming)
    #expect(posts.all.isEmpty, "the line waits for the card it would name: \(posts.all)")
    #expect(rig.entry("trip")?.dialog == nil, "one card only: no 'Open on the Mac' login card beside the sign-in card")

    step("the line names the card", posted: true) { !posts.all.isEmpty }
    #expect(posts.all == [WorkerNotice.signInLine(posted: true)])
    #expect(signIn.cardState() == .posted)

    let startsBefore = rig.starts.count
    try phone.send(prompt)
    step("signed in", posted: true) { phone.last?["outcome"] as? String == "signed_in" }
    #expect(tools.read("code-received") == Phone.code + "\n", "the code went into the login, once, and its Return on its own")
    #expect(phone.last?["id"] as? String == prompt["id"] as? String)
    #expect(phone.prompt == nil)
    step("the session that waited starts again, signed in") {
      rig.starts.count > startsBefore && rig.state("trip") == "live" && rig.mgr.signedOutThreads().isEmpty
    }
    #expect(tools.read("login-starts") == "x\n", "one login")
    for text in [phone.stateText, audit.all.joined(separator: "\n"), posts.all.joined(separator: "\n")] {
      #expect(!text.contains("GoodCode"), "the code is nowhere but in the login")
    }
    #expect(!posts.all.joined().contains("https://"), "the thread line never carries the link")
    #expect(!FileManager.default.fileExists(atPath: rig.talosHome + "/signin-answer.json"))
    #expect(!FileManager.default.fileExists(atPath: rig.talosHome + "/signin-answer.json.taken"))
  }

  @Test func noLoginStartsWithoutAFreshAppFile() throws {
    let r = try SignInRig(login: "paste")
    defer { r.end() }
    r.signIn.tickOnce()
    try r.phone.app(at: Date().timeIntervalSince1970 - 31)
    r.signIn.tickOnce()
    r.signIn.tickOnce()
    #expect(r.starts == 0 && r.audit.all.isEmpty && r.phone.stateText.isEmpty)
    #expect(r.signIn.cardState() == .none)
    r.until("a fresh file starts one") { r.phone.prompt != nil }
    #expect(r.starts == 1)
    // the helper's login is in signin.json now: it is not written over
    let mine = try #require(r.phone.prompt?["id"] as? String)
    let helpers = r.phone.stateText.replacingOccurrences(of: mine, with: String(repeating: "h", count: 32))
    try AtomicFile.write(Data(helpers.utf8), to: r.home + "/signin.json", mode: 0o600)
    r.clock.advance(6)
    r.signIn.tickOnce()
    #expect(r.phone.stateText == helpers)
  }

  @Test func anAnswerThatDoesNotVerifyTypesNothingAndSaysWhichOne() throws {
    let r = try SignInRig(login: "pasteburst")
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    let prompt = try #require(r.phone.prompt)
    let hash = try r.phone.send(prompt, tamper: true)
    r.until("refused") { r.phone.last?["outcome"] as? String == "unverified" }
    #expect(r.phone.last?["answer"] as? String == hash)
    #expect(r.phone.prompt?["id"] as? String == prompt["id"] as? String, "the login still waits")
    #expect(!r.tools.exists("code-received"))
    // the same link still takes a real one
    try r.phone.send(prompt)
    r.until("signed in") { r.phone.last?["outcome"] as? String == "signed_in" }
    #expect(r.restarted.all == ["trip"])
    // and nothing else starts while the restart clears what was signed out
    for _ in 0..<5 { r.signIn.tickOnce() }
    #expect(r.starts == 1)
    r.clock.advance(121)
    r.signIn.tickOnce()
    #expect(r.audit.count("signin_still_signed_out") == 1 && r.starts == 1)
  }

  @Test func aRefusedCodeBringsANewLinkAndOneLinkTakesOneCode() throws {
    // `paste` signs in only for GOODCODE: this code ends the login
    let r = try SignInRig(login: "paste")
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    let first = try #require(r.phone.prompt)
    try r.phone.send(first, code: "BADCODE")
    r.until("a new link") { (r.phone.prompt?["id"] as? String).map { $0 != first["id"] as? String } ?? false }
    #expect(r.phone.last?["outcome"] as? String == "wrong_code")
    #expect(r.phone.prompt?["retry"] as? Bool == true)
    // an answer for a link that is not the one waiting here may be for the helper's: it stays for its taker, with no line in the log
    try r.phone.send(first, code: "GOODCODE")
    r.signIn.tickOnce()
    #expect(FileManager.default.fileExists(atPath: r.home + "/signin-answer.json") && r.audit.count("signin_answer_ignored") == 0)
    try r.phone.send(try #require(r.phone.prompt), code: "GOODCODE")
    r.until("signed in") { r.phone.last?["outcome"] as? String == "signed_in" }
  }

  @Test func aMacWindowStartedJustBeforeTheCodeGoesInGetsNothingTyped() throws {
    let looks = Lines()  // empty until armed
    let r = try SignInRig(login: "swallow", tweak: {
      $0.ownerSigningIn = {
        guard !looks.all.isEmpty else { return false }
        defer { looks.add("look") }
        return looks.all.count > 1  // not yet at the top of the step; running by the time the code would go in
      }
    })
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    try r.phone.send(try #require(r.phone.prompt), code: "FIRSTCODE")
    looks.add("armed")
    r.signIn.tickOnce()
    #expect(r.audit.count("signin_code_submitted ok=false why=not_waiting") == 1 && r.audit.count("signin_code_submitted ok=true") == 0, "\(r.audit.all)")
  }
}
