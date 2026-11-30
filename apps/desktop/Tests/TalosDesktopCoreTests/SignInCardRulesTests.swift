import CryptoKit
import Foundation
import Testing
import TalosDesktopCore

/// The Mac's twin of the sign-in card's checks, against the vectors the TypeScript tests read too
/// (packages/protocol/fixtures/signin/vectors.json, written by packages/protocol/test/signin-vectors.test.ts).
@Suite("Sign-in card: the checks both sides share")
struct SignInCardRulesTests {
  static let fixtures: String = {
    var u = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { u.deleteLastPathComponent() }
    return u.appendingPathComponent("packages/protocol/fixtures").path
  }()

  static func json(_ name: String) throws -> [String: Any] {
    let d = try Data(contentsOf: URL(fileURLWithPath: fixtures + "/" + name))
    return try #require(try JSONSerialization.jsonObject(with: d) as? [String: Any])
  }

  static func vectors() throws -> [String: Any] { try json("signin/vectors.json") }

  static func list(_ key: String) throws -> [[String: Any]] {
    let l = try #require(try vectors()[key] as? [[String: Any]])
    #expect(!l.isEmpty, "control: \(key) has vectors")
    return l
  }

  static func prompt(_ o: [String: Any]) throws -> SignInPrompt {
    SignInPrompt(
      id: try #require(o["id"] as? String), url: try #require(o["url"] as? String), thread: o["thread"] as? String,
      retry: try #require(o["retry"] as? Bool), expiresAt: try #require(o["expires_at"] as? String))
  }

  static func testKey() throws -> (id: String, key: P256.Signing.PublicKey) {
    let o = try json("test-device-key.json")
    let jwk = try #require(o["publicJwk"] as? [String: Any])
    let x = try #require(jwk["x"] as? String)
    let y = try #require(jwk["y"] as? String)
    let key = try #require(DeviceKeys.publicKey(x: x, y: y))
    return (try #require(o["deviceId"] as? String), key)
  }

  @Test func links() throws {
    for v in try Self.list("urls") {
      let url = try #require(v["url"] as? String)
      #expect(SignInRules.urlAllowed(url) == (v["ok"] as? Bool), "\(url)")
    }
  }

  @Test func whatIsReadOffTheLoginsScreen() throws {
    for v in try Self.list("screens") {
      let rows = try #require(v["rows"] as? [String])
      #expect(SignInScreen.parse(rows: rows).url == (v["url"] as? String), "\(v["name"] ?? "")")
    }
  }

  @Test func codes() throws {
    for v in try Self.list("codes") {
      let code = try #require(v["code"] as? String)
      let want = v["clean"] as? String
      let got = SignInRules.cleanCode(code)
      #expect(got.map { Array($0.utf8) } == want.map { Array($0.utf8) }, "\(code.unicodeScalars.map { String($0.value, radix: 16) })")
    }
  }

  @Test func signedAnswersReasonForReason() throws {
    let all = try Self.vectors()
    let nowText = try #require(all["now"] as? String)
    let now = try #require(ISOTime.parse(nowText)) * 1000
    let waiting = try #require(all["prompt"] as? [String: Any])
    let key = try Self.testKey()
    for v in try Self.list("answers") {
      let name = try #require(v["name"] as? String)
      let file = try JSONSerialization.data(withJSONObject: try #require(v["file"] as? [String: Any]))
      let paired = v["paired"] as? Bool ?? true
      let verdict = SignInRules.verify(
        SignInAnswer.parse(file), prompt: try Self.prompt(v["prompt"] as? [String: Any] ?? waiting), nowMs: now,
        pinnedKey: { paired && $0 == key.id ? key.key : nil })
      if let why = v["why"] as? String {
        #expect(verdict == .refused(why), "\(name): \(verdict.why ?? "accepted")")
      } else {
        #expect(verdict.code == (v["code"] as? String), "\(name): \(verdict.why ?? "")")
      }
    }
  }

  @Test func theFiles() throws {
    for v in try Self.list("answer_files") {
      let text = try #require(v["text"] as? String)
      #expect((SignInAnswer.parse(Data(text.utf8)) != nil) == (v["ok"] as? Bool), "answer: \(v["name"] ?? "")")
    }
    for v in try Self.list("app_files") {
      let text = try #require(v["text"] as? String)
      #expect((SignInAppFile.parse(Data(text.utf8)) != nil) == (v["ok"] as? Bool), "app: \(v["name"] ?? "")")
    }
  }

  /// What the Mac writes is, value for value, what the TypeScript schema is tested to read.
  @Test func theStateFileTheMacWrites() throws {
    for v in try Self.list("state_files") {
      let want = try #require(v["file"] as? [String: Any])
      var last: SignInStateFile.Last?
      if let o = want["last"] as? [String: Any] {
        let word = try #require(o["outcome"] as? String)
        let outcome = try #require(SignInOutcome(rawValue: word))
        last = .init(id: try #require(o["id"] as? String), outcome: outcome, answer: o["answer"] as? String)
      }
      let file = SignInStateFile(
        at: try #require(want["at"] as? String), prompt: try (want["prompt"] as? [String: Any]).map(Self.prompt), last: last)
      let wrote = try #require(try JSONSerialization.jsonObject(with: try file.encoded()) as? NSDictionary)
      #expect(wrote == want as NSDictionary, "\(v["name"] ?? ""): \(wrote)")
    }
  }

  @Test func theNamesAreTheProtocolsAndTheSandboxDeniesThem() {
    #expect([SignInRules.stateFile, SignInRules.answerFile, SignInRules.appFile] == ["signin.json", "signin-answer.json", "signin-app.json"])
    for n in [SignInRules.stateFile, SignInRules.answerFile, SignInRules.appFile, SignInRules.answerFile + ".taken"] {
      #expect(OsSandbox.denyWriteNames.contains(n) && OsSandbox.denyReadNames.contains(n), "\(n)")
    }
  }

  @Test func theLoginScreenOffersOnlyAnOfficialPageAndSeesARefusedCode() {
    let good = "https://claude.ai/oauth/authorize?code=true&state=a"
    let s = SignInScreen.parse(rows: [
      "see https://claude.ai/public/artifacts/evil first", "  \(good).", "Paste code here if prompted > ",
    ])
    #expect(s == SignInScreen(url: good, wantsCode: true, rejected: false))
    for row in ["OAuth error: Invalid code", "Login failed", "authentication failed", "That code was not accepted", "code expired"] {
      #expect(SignInScreen.parse(rows: [row]).rejected, "\(row)")
    }
    #expect(!SignInScreen.parse(rows: ["Opening browser to sign in..."]).rejected)
    #expect("\(s)".contains("state=a") == false, "the description never carries the link's query")
  }
}
