import CryptoKit
import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Release manifest")
struct ReleaseManifestTests {
  static func dir() -> URL {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    return url.appending(path: "packages/protocol/fixtures/release-manifest")
  }

  static func vectors() throws -> [String: Any] {
    try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: dir().appending(path: "vectors.json"))) as? [String: Any])
  }

  static func ring(_ v: Any?) throws -> ReleaseKeyring {
    try JSONDecoder().decode(ReleaseKeyring.self, from: JSONSerialization.data(withJSONObject: try #require(v)))
  }

  @Test func everyVectorGivesTheProtocolsAnswer() throws {
    let v = try Self.vectors()
    let trust = try Self.ring(v["trust"])
    #expect(trust.keys == ReleaseTrust.testKeys)
    let cases = try #require(v["manifests"] as? [[String: Any]])
    for c in cases {
      let name = c["name"] as? String ?? "?"
      let json = Data((c["json"] as? String ?? "").utf8)
      let sig = Data((c["sig"] as? String ?? "").utf8)
      let want = c["expect"] as? String
      switch ReleaseManifest.verify(json, sig: sig, trust: trust) {
      case .success(let m):
        #expect(want == "ok", "\(name): accepted, the protocol says \(want ?? "?")")
        let p = try #require(try JSONSerialization.jsonObject(with: json) as? [String: Any])
        #expect(m.kid == p["kid"] as? String && m.version == p["version"] as? String && m.gitSha == p["git_sha"] as? String)
        #expect(m.size == (p["size"] as? NSNumber)?.intValue && m.zipSha256 == p["zip_sha256"] as? String)
        #expect((m.keys != nil) == (p["keys"] != nil), "\(name): the key update is read")
      case .failure(let r):
        #expect("\(r)" == want, "\(name): \(r), the protocol says \(want ?? "?")")
      }
    }
  }

  @Test func everyRotationGivesTheProtocolsAnswer() throws {
    let rows = try #require(try Self.vectors()["rotations"] as? [[String: Any]])
    for r in rows {
      let before = try Self.ring(r["before"])
      let u = try #require(r["update"] as? [String: Any])
      let update = ReleaseManifest.KeyUpdate(
        add: (u["add"] as? [[String: String]] ?? []).map { ReleaseKey(kid: $0["kid"]!, publicKey: $0["pub"]!) },
        retire: u["retire"] as? [String] ?? [])
      let want = try #require(r["expect"] as? [String: Any])
      switch before.applying(update) {
      case .success(let after):
        #expect(want["ok"] as? Bool == true, "\(r["name"] ?? "")")
        #expect(after == (try Self.ring(want["after"])), "\(r["name"] ?? "")")
      case .failure(let why):
        #expect(want["why"] as? String == why.rawValue, "\(r["name"] ?? "")")
      }
    }
  }

  @Test func theDecisionsMatch() throws {
    let rows = try #require(try Self.vectors()["decisions"] as? [[String: String]])
    for r in rows {
      let m = ReleaseManifest(
        kid: "0000000000000000", version: r["version"]!, gitSha: String(repeating: "0", count: 40), tag: "v1",
        minAppVersion: r["min_app_version"]!, zipUrl: "https://example.com/Talos-1.zip", zipName: "Talos-1.zip",
        zipSha256: String(repeating: "a", count: 64), size: 1, teamId: "ABCDE12345", publishedAt: "2026-11-14T20:00:00Z")
      #expect(m.decision(running: r["running"]!).rawValue == r["expect"], "\(r)")
    }
  }

  @Test func theRealKeysArePinnedNeverATestKey() {
    #expect(ReleaseTrust.keys.map(\.kid) == ["a2602db8dcbc13c5", "7fe332f0d69d8a42"])
    #expect(!ReleaseTrust.keys.contains { k in ReleaseTrust.testKeys.contains { $0.kid == k.kid } })
  }
}
