import CryptoKit
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite struct SystemPostTests {
  struct Fixture: Decodable {
    struct KeyFile: Decodable {
      var `public`: String
    }
    var key_file: KeyFile
    var method: String
    var path: String
    var ts: Int
    var nonce: String
    var body: String
    var signing_string: String
    var authorization: String
  }

  static let fixtureURL = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .appendingPathComponent("Fixtures/bridge-system-post.json")

  private func fixture() throws -> (Fixture, Data) {
    let data = try Data(contentsOf: Self.fixtureURL)
    let o = try #require((try JSONSerialization.jsonObject(with: data)) as? [String: Any])
    let keyFile = try JSONSerialization.data(withJSONObject: ["v": 1].merging(o["key_file"] as? [String: Any] ?? [:]) { a, _ in a })
    return (try JSONDecoder().decode(Fixture.self, from: data), keyFile)
  }

  @Test func theSigningStringAndTheHeaderAreTheBridgesAndTheSignatureChecks() throws {
    let (f, keyFile) = try fixture()
    let key = try #require(SystemPost.key(keyFile))
    let body = Data(f.body.utf8)
    #expect(SystemPost.signingString(method: f.method, path: f.path, ts: f.ts, nonce: f.nonce, body: body) == f.signing_string)
    let mine = try #require(SystemPost.authorization(key: key, method: f.method, path: f.path, ts: f.ts, nonce: f.nonce, body: body))
    let prefix = { (h: String) in h.components(separatedBy: ",sig=")[0] }
    #expect(prefix(mine) == prefix(f.authorization))
    let rawPub = try #require(DeviceKeys.base64url(f.key_file.public))
    let pub = try Curve25519.Signing.PublicKey(rawRepresentation: rawPub)
    let sig = { (h: String) in DeviceKeys.base64url(h.components(separatedBy: ",sig=")[1]) ?? Data() }
    #expect(pub.isValidSignature(sig(f.authorization), for: Data(f.signing_string.utf8)), "the bridge's signature checks with the Mac's key")
    #expect(pub.isValidSignature(sig(mine), for: Data(f.signing_string.utf8)), "the Mac's signature checks with the bridge's key")
  }

  @Test func theRequestGoesOnlyToASecureRelayAndAThreadId() throws {
    let (_, keyFile) = try fixture()
    let key = try #require(SystemPost.key(keyFile))
    let r = try #require(SystemPost.request(relayUrl: "https://relay.example.com/", key: key, thread: "inbox", text: "x", now: Date()))
    #expect(r.url?.absoluteString == "https://relay.example.com/bridge/post" && r.httpMethod == "POST")
    #expect(r.value(forHTTPHeaderField: "authorization")?.hasPrefix("TalosBridge key_id=\(key.keyId),ts=") == true)
    #expect(SystemPost.request(relayUrl: "http://relay.example.com", key: key, thread: "inbox", text: "x", now: Date()) == nil)
    #expect(SystemPost.request(relayUrl: "http://localhost:8787", key: key, thread: "inbox", text: "x", now: Date()) != nil)
    #expect(SystemPost.request(relayUrl: "https://relay.example.com", key: key, thread: "../x", text: "x", now: Date()) == nil)
  }
}
