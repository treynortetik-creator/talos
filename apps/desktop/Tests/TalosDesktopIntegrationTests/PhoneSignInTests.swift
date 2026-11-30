import CryptoKit
import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// A signed-out thread session, signed in from the phone (docs/OPTION-C.md "Signing in from the phone"): the Mac's `PhoneSignIn`
/// against the FAKE `claude auth login` on a real pty (`FakeTools`), and in the first test against a real private tmux worker.
/// The real `claude` is never run. The test plays the bridge: it writes signin-app.json and signin-answer.json, signed with the
/// committed test device key.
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

private final class Switch: @unchecked Sendable {
  private let lock = NSLock()
  private var v = false
  var on: Bool {
    get { lock.withLock { v } }
    set { lock.withLock { v = newValue } }
  }
}

/// Holds one `claude auth status` open until the test lets it go.
private final class HungStatus: @unchecked Sendable {
  let entered = DispatchSemaphore(value: 0)
  let release = DispatchSemaphore(value: 0)
  let calls = Lines()
  func check() -> ClaudeSignInPlan.Check {
    calls.add("status")
    entered.signal()
    _ = release.wait(timeout: .now() + 90)
    return .signedIn
  }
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
  let threads = Lines()
  var active = true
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

  private final class Flag: @unchecked Sendable { var on = true }
  private let activeFlag = Flag()
  func passive() { activeFlag.on = false }

  func make(env: [String: String], timings: PhoneSignIn.Timings) {
    let claude = tools.claude
    let restarted = self.restarted
    var d = PhoneSignIn.Deps(
      home: home, login: { ClaudeLoginSession(claude: claude, env: env) },
      status: { ClaudeSignIn.check(claude: claude, env: env, timeout: 30) }, signedOutThreads: { ["trip"] },
      restartThread: { restarted.add($0) })
    let audit = self.audit
    let clock = self.clock
    let flag = activeFlag
    d.audit = { audit.add($0) }
    d.awake = { clock.now }
    d.active = { flag.on }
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

@Suite("Phone sign-in on the Mac", .serialized)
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
    #expect(r.phone.last?["id"] as? String == first["id"] as? String)
    #expect(r.phone.prompt?["retry"] as? Bool == true)
    // the old tap, again: for a link that is not waiting any more
    try r.phone.send(first, code: "GOODCODE")
    r.signIn.tickOnce()
    #expect(r.audit.count("signin_answer_ignored") == 1)
    try r.phone.send(try #require(r.phone.prompt), code: "GOODCODE")
    r.until("signed in") { r.phone.last?["outcome"] as? String == "signed_in" }
  }

  @Test func aSecondAnswerForALinkThatTookACodeIsIgnored() throws {
    // `hang` shows nothing; `url` shows a link and waits for no code, so use a paste login that never ends
    let r = try SignInRig(login: "swallow")
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    let prompt = try #require(r.phone.prompt)
    try r.phone.send(prompt, code: "FIRSTCODE")
    r.until("typed") { r.tools.read("code-received") == "FIRSTCODE\n" }
    try r.phone.send(prompt, code: "SECONDCODE")
    r.signIn.tickOnce()
    #expect(r.audit.count("signin_answer_ignored") == 1)
    // hung on the code: after the wait, a fresh login and a new link, never a card that does not end
    r.clock.advance(91)
    r.until("a new link") { (r.phone.prompt?["id"] as? String).map { $0 != prompt["id"] as? String } ?? false }
    #expect(r.phone.last?["outcome"] as? String == "ended")
    #expect(r.phone.prompt?["retry"] as? Bool == false)
    #expect(r.starts == 2)
  }

  @Test func aLoginThatKeepsDyingIsStartedThreeTimesWithABackoffThenWaitsForTheOwner() throws {
    let r = try SignInRig(login: "fail")
    defer { r.end() }
    r.until("the first start") { r.starts == 1 }
    func settle() { for _ in 0..<5 { r.signIn.tickOnce() } }
    /// Runs one whole sign-in to its end: three starts, the second 5 s and the third 10 s after the one before died.
    func oneRun(_ n: Int) {
      let base = (n - 1) * 3
      for (i, wait) in [5.0, 10.0].enumerated() {
        r.until("death \(i + 1) of run \(n)") { r.audit.count("signin_started") == n && r.signIn.loginPid == nil && r.starts == base + i + 1 }
        r.clock.advance(wait - 0.5)
        settle()
        #expect(r.starts == base + i + 1, "run \(n): not before its backoff of \(wait) s")
        r.clock.advance(0.5)
        r.until("restart \(i + 1) of run \(n)") { r.starts == base + i + 2 }
      }
      r.until("run \(n) ended") { r.signIn.loginPid == nil && r.phone.prompt == nil }
      settle()
      #expect(r.starts == base + 3, "three starts in all")
    }
    oneRun(1)
    for n in 2...3 {
      r.clock.advance(599)
      settle()
      #expect(r.audit.count("signin_started") == n - 1, "not a tight loop")
      r.clock.advance(2)
      r.until("sign-in \(n)") { r.audit.count("signin_started") == n }
      oneRun(n)
    }
    // three in a row with no code typed: now only the owner's own message (newer than the last end) starts another
    let before = Date().timeIntervalSince1970 - 60
    for _ in 0..<5 {
      r.clock.advance(601)
      try r.phone.app(ownerAt: before)
      r.signIn.tickOnce()
    }
    #expect(r.audit.count("signin_started") == 3 && r.starts == 9)
    #expect(r.audit.count("signin_tries_used_up") == 1)
    r.until("heard from the owner", ownerAt: Date().timeIntervalSince1970 + 5) { r.audit.count("signin_started") == 4 }
  }

  @Test func stoppingEndsTheLoginAndSaysNothingWaits() throws {
    let r = try SignInRig(login: "paste")
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    let id = try #require(r.phone.prompt?["id"] as? String)
    let pid = try #require(r.signIn.loginPid)
    r.signIn.stop()
    #expect(waitUntil(timeout: 20) { kill(pid, 0) != 0 }, "the login is not left running")
    r.signIn.tickOnce()  // behind the close, which a stop does not wait for
    #expect(r.phone.prompt == nil)
    #expect(r.phone.last?["id"] as? String == id && r.phone.last?["outcome"] as? String == "ended")
    r.signIn.tickOnce()
    #expect(r.starts == 1, "stopped: nothing starts")
  }

  /// Both of Main's sign-in labels: a start waiting on the sign-in screen, and a running session whose login ran out. The phone's
  /// restart and the Mac window's can both fire for one sign-in; Main starts again once.
  @Test(.enabled(if: Rig.hasTmux), arguments: [("login-method", "sign in"), ("login-hint", "login expired")])
  func mainShowingEitherSignInLabelIsRestartedOnce(mode: String, label: String) throws {
    var t = Rig.defaultTimings()
    if mode == "login-hint" { t.dialogStall = 0 }  // a running session's sign-in is read off a settled screen
    let r = try Rig(.tmux, scenario: "main-first-start.sh", env: ["FAKE_FS_END": mode], timings: t)
    defer { r.teardown() }
    r.start()
    #expect(r.wait(40) { r.sup.status.needsYou == .dialog(label) }, "\(String(describing: r.sup.status.needsYou)) audit: \(r.audit)")
    let before = r.starts.count
    var d = PhoneSignIn.Deps(
      home: r.talosHome, login: { nil }, status: { .signedIn }, signedOutThreads: { [] }, restartThread: { _ in })
    d.watchMain(r.sup)
    #expect(d.mainSignedOut(), "\(label) is the sign-in")
    d.restartMain()
    r.sup.restartAfterSignIn()  // the Mac window's, for the same sign-in
    #expect(r.wait(40) { r.starts.count == before + 1 }, "starts \(r.starts.count) audit: \(r.audit)")
    // the new start comes to the same screen and is asked nothing again
    #expect(r.wait(40) { r.sup.status.needsYou == .dialog(label) }, "audit: \(r.audit)")
    #expect(r.starts.count == before + 1, "once: \(r.starts)")
  }

  /// The late one of the two: by then Main has started again and shows no sign-in.
  @Test(.enabled(if: Rig.hasTmux)) func aMainThatShowsNoSignInIsNotRestarted() throws {
    let r = try Rig(.tmux, scenario: "main-first-start.sh", env: ["FAKE_FS_END": "ready"])
    defer { r.teardown() }
    r.start()
    #expect(r.wait(40) { r.audit.contains("screen=login_success") }, "audit: \(r.audit)")
    let before = r.starts.count
    r.sup.restartAfterSignIn()
    #expect(!r.wait(8) { r.starts.count > before }, "starts: \(r.starts) audit: \(r.audit)")
  }

  @Test func theLiveLoginAndStatusOpenNoBrowser() throws {
    let tools = try FakeTools()
    defer { tools.remove() }
    let env = tools.env.merging(["FAKE_LOGIN": "hang", "BROWSER": "open-a-tab"]) { _, b in b }
    let options = WorkerManager.Options(
      talosHome: tools.dir, agentDir: tools.dir, claudePath: tools.claude, permissionFlag: nil, tmux: "/usr/bin/false", tmuxConf: "/dev/null")
    let mgr = WorkerManager(options: options, probe: LiveSystem(loginEnv: { env }), baseEnv: { env })
    let deps = mgr.phoneSignInDeps()
    _ = deps.status()
    #expect(tools.read("browser-status") == "/usr/bin/true\n")
    let login = try #require(deps.login())
    defer { login.stop() }
    try login.start()
    #expect(tools.pid("login-runs") > 0)
    #expect(tools.read("browser-login") == "/usr/bin/true\n")
  }

  @Test func theMacsOwnSignInWindowEndsThePhonesLoginAndStartsNone() throws {
    let atTheMac = Switch()
    let r = try SignInRig(login: "paste", tweak: { $0.ownerSigningIn = { atTheMac.on } })
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    let pid = try #require(r.signIn.loginPid)
    atTheMac.on = true
    r.signIn.tickOnce()
    #expect(r.signIn.loginPid == nil && r.phone.prompt == nil)
    #expect(r.phone.last?["outcome"] as? String == "ended")
    #expect(waitUntil(timeout: 20) { kill(pid, 0) != 0 }, "the phone's login is not left running")
    for _ in 0..<5 {
      r.clock.advance(601)
      try r.phone.app()
      r.signIn.tickOnce()
    }
    #expect(r.signIn.loginPid == nil && r.audit.count("signin_started") == 1, "\(r.audit.all)")
    atTheMac.on = false
    r.until("the window is gone") { r.phone.prompt != nil }
  }

  /// The Mac's "Open on the Mac" offer is left out only while a phone login waits: with none coming, the owner has that card.
  @Test(arguments: ["tries-used-up", "mac-window"])
  func theOpenOnTheMacCardComesBackOnceNoPhoneLoginWaits(why: String) throws {
    let tools = try FakeTools()
    defer { tools.remove() }
    let rig = try WorkerRig(scenario: "worker-signin.sh", extraEnv: ["FAKE_AUTH_OK": tools.dir + "/auth-ok"])
    defer { rig.teardown() }
    let phone = Phone(home: rig.talosHome)
    try phone.pair()
    let env = tools.env.merging(["FAKE_LOGIN": why == "mac-window" ? "paste" : "fail"]) { _, b in b }
    let claude = tools.claude
    let atTheMac = Switch()
    var deps = rig.mgr.phoneSignInDeps()
    deps.login = { ClaudeLoginSession(claude: claude, env: env) }
    deps.status = { ClaudeSignIn.check(claude: claude, env: env, timeout: 30) }
    deps.ownerSigningIn = { atTheMac.on }
    var timings = PhoneSignIn.Timings()
    timings.respawn = 0.05
    rig.mgr.attachPhoneSignIn(deps, timings: timings)
    let signIn = try #require(rig.mgr.phoneSignIn)
    defer { signIn.stop() }
    func step(_ what: String, _ done: () -> Bool) {
      let ok = waitUntil(timeout: 90) {
        try? phone.app()
        signIn.tickOnce()
        rig.mgr.tickOnce()
        return done()
      }
      #expect(ok, "never: \(what); \(rig.why("trip"))")
    }
    try phone.app()
    rig.firstTick()
    try rig.wake("trip")
    step("signed out") { !rig.mgr.signedOutThreads().isEmpty }
    if why == "mac-window" {
      step("the phone's login waits") { phone.prompt != nil }
      #expect(rig.entry("trip")?.dialog == nil, "one card while the phone's login waits")
      atTheMac.on = true
    }
    step("the Mac's card is offered again") { rig.entry("trip")?.dialog?.kind == .login }
    #expect(signIn.cardState() != .none, "with the bridge's file still fresh")
  }

  @Test func stoppingDoesNotWaitForAHungStatusCheckAndNothingRestartsAfterIt() throws {
    try stopWhileTheStatusHangs { $0.stop() }
  }

  @Test func quittingWaitsOnlySoLongForAHungStatusCheck() throws {
    try stopWhileTheStatusHangs { $0.stopForQuit(within: 0.5) }
  }

  private func stopWhileTheStatusHangs(_ stop: @escaping @Sendable (PhoneSignIn) -> Void) throws {
    let hung = HungStatus()
    let r = try SignInRig(login: "paste", tweak: { $0.status = { hung.check() } })
    defer { r.end() }
    try r.phone.app()
    let signIn: PhoneSignIn = r.signIn
    let ticked = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
      signIn.tickOnce()
      ticked.signal()
    }
    #expect(hung.entered.wait(timeout: .now() + 30) == .success, "control: the step is in the status check")
    let stopped = DispatchSemaphore(value: 0)
    Thread.detachNewThread {
      stop(signIn)
      stopped.signal()
    }
    let returned = stopped.wait(timeout: .now() + 30) == .success
    hung.release.signal()  // it now says "signed in", to a sign-in that was stopped
    #expect(returned, "the stop waited for the status check")
    #expect(ticked.wait(timeout: .now() + 30) == .success)
    if !returned { _ = stopped.wait(timeout: .now() + 30) }
    signIn.tickOnce()  // behind the close on the same queue
    #expect(r.restarted.all.isEmpty, "nothing restarts during a quit: \(r.audit.all)")
    #expect(r.audit.count("signin_done") == 0 && hung.calls.all.count == 1)
  }

  @Test func aDetachedManagerRestartsNothing() throws {
    let rig = try WorkerRig()
    defer { rig.teardown() }
    rig.firstTick()
    try rig.wake("trip")
    #expect(waitUntil(timeout: 90) { rig.mgr.tickOnce(); return rig.state("trip") == "live" }, "\(rig.why("trip"))")
    let starts = rig.starts.count
    let before = rig.allEvents.count
    rig.mgr.detach()
    rig.mgr.restartForSignIn("trip")
    _ = rig.mgr.isActive  // behind the restart on the same queue
    #expect(rig.state("trip") == "live", "no restart was begun")
    #expect(rig.starts.count == starts && rig.allEvents.count == before, "it no longer holds workers.lock: \(rig.allEvents)")
  }

  @Test func aCodeThatOnlyPartlyWentInBringsAFreshLogin() throws {
    let failOnce = Switch()
    failOnce.on = true
    let r = try SignInRig(login: "swallow", tweak: {
      $0.type = { login, code in
        guard failOnce.on else { return login.submit(code: code) }
        failOnce.on = false
        return false  // part of the code is in the login's input
      }
    })
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    let first = try #require(r.phone.prompt)
    let pid = try #require(r.signIn.loginPid)
    let hash = try r.phone.send(first)
    r.signIn.tickOnce()
    #expect(r.phone.last?["outcome"] as? String == "not_taken" && r.phone.last?["answer"] as? String == hash)
    #expect(r.signIn.loginPid != pid, "a replacement code is never joined onto the half-typed one")
    r.until("a new link") { (r.phone.prompt?["id"] as? String).map { $0 != first["id"] as? String } ?? false }
    #expect(r.phone.last?["outcome"] as? String == "not_taken", "what came of the first one is still what was said")
  }

  @Test func aMacWindowStartedDuringAStatusCheckGetsNoSecondLogin() throws {
    let arm = Switch()
    let atTheMac = Switch()
    let made = Lines()
    let r = try SignInRig(login: "swallow", tweak: { d in
      let (login, status) = (d.login, d.status)
      d.login = {
        made.add("login")
        return login()
      }
      d.status = {
        if arm.on { atTheMac.on = true }
        return status()
      }
      d.ownerSigningIn = { atTheMac.on }
    })
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    try r.phone.send(try #require(r.phone.prompt), code: "FIRSTCODE")
    r.until("typed") { r.tools.read("code-received") == "FIRSTCODE\n" }
    arm.on = true
    r.clock.advance(91)  // hung on the code: this step asks Claude, then would start a fresh login
    r.signIn.tickOnce()
    #expect(made.all.count == 1 && r.signIn.loginPid == nil, "\(r.audit.all)")
  }

  @Test func aMacWindowStartedJustBeforeTheCodeGoesInGetsNothingTyped() throws {
    let arm = Switch()
    let asked = Switch()
    let r = try SignInRig(login: "swallow", tweak: {
      $0.ownerSigningIn = {
        guard arm.on else { return false }
        defer { asked.on = true }
        return asked.on  // not yet at the top of the step; running by the time the code would go in
      }
    })
    defer { r.end() }
    r.until("a link") { r.phone.prompt != nil }
    try r.phone.send(try #require(r.phone.prompt), code: "FIRSTCODE")
    arm.on = true
    r.signIn.tickOnce()
    #expect(r.audit.count("signin_code_submitted ok=false why=not_waiting") == 1, "\(r.audit.all)")
    #expect(r.audit.count("signin_code_submitted ok=true") == 0)
  }

  @Test func whatAnEarlierCopyLeftIsNobodys() throws {
    let r = try SignInRig(login: "paste")
    defer { r.end() }
    try Data("{}".utf8).write(to: URL(fileURLWithPath: r.home + "/signin-answer.json"))
    try Data("{}".utf8).write(to: URL(fileURLWithPath: r.home + "/signin-answer.json.taken"))
    try Data("stale".utf8).write(to: URL(fileURLWithPath: r.home + "/signin.json"))
    r.signIn.tickOnce()
    #expect(!r.tools.exists("home/signin-answer.json") && !r.tools.exists("home/signin-answer.json.taken"))
    #expect(r.phone.state["prompt"] == nil && r.phone.state["v"] as? Int == 1)
  }

  @Test func aPassiveCopyStartsNothingAndWritesNothing() throws {
    let r = try SignInRig(login: "paste")
    defer { r.end() }
    r.passive()
    try Data("mine".utf8).write(to: URL(fileURLWithPath: r.home + "/signin-answer.json"))
    try r.phone.app()
    for _ in 0..<5 { r.signIn.tickOnce() }
    r.signIn.stop()
    #expect(r.starts == 0 && r.phone.stateText.isEmpty && r.tools.exists("home/signin-answer.json"))
  }
}
