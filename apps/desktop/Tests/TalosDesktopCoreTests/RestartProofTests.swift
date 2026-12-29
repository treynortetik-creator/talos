import CryptoKit
import Foundation
import Testing
import TalosTestSupport
@testable import TalosDesktopCore

@Suite("RestartProofCheck")
struct RestartProofTests {
  static let fixtures = A2Fixtures.dir.deletingLastPathComponent().appendingPathComponent("agent-request")
  static func data(_ name: String) throws -> Data { try Data(contentsOf: fixtures.appendingPathComponent(name)) }
  static let pinned: [String: [String: String]] = {
    let o = try! A2Fixtures.object("pinned-devices")
    return o.mapValues { $0 as! [String: String] }
  }()
  static func fixtureKey(_ id: String) -> P256.Signing.PublicKey? {
    pinned[id].flatMap { DeviceKeys.publicKey(x: $0["x"] ?? "", y: $0["y"] ?? "") }
  }
  static let fixtureNow = ISOTime.parse("2026-11-12T17:00:01.000Z")! * 1000
  static let fixtureId = "01KA0000000000000000000002"

  struct Phone {
    let key = P256.Signing.PrivateKey()
    var id: String { DeviceKeys.deviceId(of: key.publicKey) }
    static func b64url(_ d: Data) -> String {
      d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    var jwk: [String: String] {
      let x = key.publicKey.x963Representation
      return ["kty": "EC", "crv": "P-256", "x": Self.b64url(x.subdata(in: 1..<33)), "y": Self.b64url(x.subdata(in: 33..<65))]
    }
    func sign(_ signed: Data, as device: String? = nil) -> String {
      let digest = SHA256.hash(data: signed).map { String(format: "%02x", $0) }.joined()
      return Self.b64url(try! key.signature(for: Data("talos-owner/v1\n\(device ?? id)\n\(digest)".utf8)).rawRepresentation)
    }
    func frame(controlId: String, tsMs: Double, _ edit: (inout [String: Any]) -> Void = { _ in }) -> Data {
      var o: [String: Any] = [
        "v": 1, "type": "agent.recover", "id": "01KA00000000000000000000F1", "ts": ISOTime.string(tsMs / 1000), "control_id": controlId,
        "action": "restart", "device_id": id,
      ]
      edit(&o)
      return try! JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])
    }
    func proof(controlId: String, tsMs: Double, _ edit: (inout [String: Any]) -> Void = { _ in }) -> RestartProof {
      let signed = frame(controlId: controlId, tsMs: tsMs, edit)
      return RestartProof(deviceId: id, osig: sign(signed), signed: signed)
    }
  }

  static let now: Double = 1_794_500_000_000
  static func verify(_ p: RestartProof, phone: Phone, controlId: String = "c1", nowMs: Double = now, used: Set<String> = []) -> RestartProofCheck.Verdict {
    RestartProofCheck.verify(p, controlId: controlId, nowMs: nowMs, pinnedKey: { $0 == phone.id ? phone.key.publicKey : nil }, isUsed: { used.contains($0) })
  }

  // MARK: the bytes the web app signed, read the way the Mac reads them

  @Test func theSharedFixtureVerifiesHereByteForByte() throws {
    guard case .request(let r) = AgentRequestFile.parseForTest(try Self.data("agent-request-owner.json")) else { Issue.record("not a request"); return }
    guard case .present(let p) = r.proof else { Issue.record("no proof: \(r.proof)"); return }
    #expect(r.controlId == Self.fixtureId)
    let v = RestartProofCheck.verify(p, controlId: r.controlId, nowMs: Self.fixtureNow, pinnedKey: Self.fixtureKey, isUsed: { _ in false })
    #expect(v == .ok(deviceId: "d_rjxnk4xufxem5xago5zd", usedKey: RestartProofCheck.usedKey(p), signedMs: Self.fixtureNow - 1000))
    // the signed bytes are the frame's own fields, minus the signature: the same frame the protocol test signed
    let frame = try #require(JSONSerialization.jsonObject(with: try Self.data("agent-recover-signed.json")) as? [String: Any])
    let signed = try #require(JSONSerialization.jsonObject(with: p.signed) as? [String: Any])
    #expect(Set(signed.keys) == Set(frame.keys).subtracting(["osig"]))
    #expect(frame["osig"] as? String == p.osig)
    // control: one byte of what was signed changed, and the same check says no
    var bent = p
    bent.signed = Data(String(decoding: p.signed, as: UTF8.self).replacingOccurrences(of: "restart", with: "restarT").utf8)
    #expect(RestartProofCheck.verify(bent, controlId: r.controlId, nowMs: Self.fixtureNow, pinnedKey: Self.fixtureKey, isUsed: { _ in false }) == .no(.signature))
    // and the asker: the owner's
    #expect(AgentRecovery.asker(r, nowMs: Self.fixtureNow, pinnedKey: Self.fixtureKey, isUsed: { _ in false }) == .owner(usedKey: RestartProofCheck.usedKey(p), signedMs: Self.fixtureNow - 1000))
    let size = try Self.data("agent-request-owner.json").count
    #expect(size < 1024 && size < AgentRequest.maxBytes, "\(size) bytes, pretty-printed")
  }

  // MARK: every way a proof is wrong

  @Test func revokedOrMissingInDevicesJsonIsNoSigner() throws {
    let phone = Phone()
    let p = phone.proof(controlId: "c1", tsMs: Self.now)
    let dir = TestTemp.base + "rproof-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let devices = dir + "/devices.json"
    func write(_ entries: [[String: Any]]) throws {
      try JSONSerialization.data(withJSONObject: ["version": 1, "devices": entries]).write(to: URL(fileURLWithPath: devices))
    }
    let check = { RestartProofCheck.verify(p, controlId: "c1", nowMs: Self.now, pinnedKey: { DeviceKeys.pinnedKey($0, devicesPath: devices) }, isUsed: { _ in false }) }
    let entry: [String: Any] = ["id": phone.id, "name": "Test phone", "pubkey_jwk": phone.jwk, "pinned_at": "2026-11-01T00:00:00.000Z"]
    try write([entry])
    #expect(check() == .ok(deviceId: phone.id, usedKey: RestartProofCheck.usedKey(p), signedMs: Self.now), "control: pinned, it passes")
    var revoked = entry
    revoked["revoked_at"] = "2026-11-02T00:00:00.000Z"
    try write([revoked])
    #expect(check() == .no(.device))
    try write([entry, revoked])
    #expect(check() == .no(.device), "any revoked entry for the id: the bridge keeps a tombstone")
    try write([["id": Phone().id, "name": "x", "pubkey_jwk": Phone().jwk, "pinned_at": "2026-11-01T00:00:00.000Z"]])
    #expect(check() == .no(.device), "not present")
    unlink(devices)
    #expect(check() == .no(.device), "no file")
  }

  @Test func signedForAnotherRequestActionOrFrameTypeFails() {
    let phone = Phone()
    #expect(Self.verify(phone.proof(controlId: "c2", tsMs: Self.now), phone: phone) == .no(.controlId))
    #expect(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["action"] = "restore_last_good" }, phone: phone) == .no(.frame))
    #expect(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["type"] = "card.resolve" }, phone: phone) == .no(.frame))
    #expect(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["type"] = "session.control" }, phone: phone) == .no(.frame))
    #expect(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["v"] = 2 }, phone: phone) == .no(.frame))
    #expect(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["device_id"] = Phone().id }, phone: phone) == .no(.frame))
    #expect(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["control_id"] = nil }, phone: phone) == .no(.controlId))
    #expect(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["control_id"] = 1 }, phone: phone) == .no(.controlId))
    // valid signature over bytes that are not JSON at all
    let junk = Data("not json".utf8)
    #expect(Self.verify(RestartProof(deviceId: phone.id, osig: phone.sign(junk), signed: junk), phone: phone) == .no(.frame))
  }

  @Test func aDialogAnswersProofIsNotARestartProof() throws {
    let a = try #require(try A2Fixtures.answer("dialog-answer"))
    let p = RestartProof(deviceId: a.proof.deviceId, osig: a.proof.osig, signed: Data(a.proof.signed.utf8))
    let v = RestartProofCheck.verify(p, controlId: a.controlId, nowMs: A2Fixtures.nowMs, pinnedKey: Self.fixtureKey, isUsed: { _ in false })
    #expect(v == .no(.frame), "the signature is good; what it signed is a card.resolve")
  }

  @Test func aTimeOutsideTheWindowOrBeforeTheLaunchIsOutOfTimeNotBad() {
    let phone = Phone()
    let at = { (offset: Double) -> RestartProofCheck.Verdict in
      let p = phone.proof(controlId: "c1", tsMs: Self.now + offset)
      return Self.verify(p, phone: phone)
    }
    let skewed = { (v: RestartProofCheck.Verdict) -> Bool in if case .outOfTime(_, _, .skew) = v { return true } else { return false } }
    #expect(!skewed(at(-RestartProofCheck.maxAgeMs)), "five minutes old exactly is still in")
    #expect(skewed(at(-RestartProofCheck.maxAgeMs - 1000)))
    #expect(skewed(at(-8 * 24 * 3_600_000)), "the bridge takes a frame up to 8 days old; the Mac does not")
    #expect(!skewed(at(RestartProofCheck.maxFutureMs)))
    #expect(skewed(at(RestartProofCheck.maxFutureMs + 1000)))
    #expect(skewed(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["ts"] = "yesterday" }, phone: phone)))
    #expect(skewed(Self.verify(phone.proof(controlId: "c1", tsMs: Self.now) { $0["ts"] = Self.now }, phone: phone)))
    // signed before this app started, though in the window
    let p = phone.proof(controlId: "c1", tsMs: Self.now - 60_000)
    let v = RestartProofCheck.verify(
      p, controlId: "c1", nowMs: Self.now, launchedAtMs: Self.now - 30_000, pinnedKey: { _ in phone.key.publicKey }, isUsed: { _ in false })
    #expect(v == .outOfTime(usedKey: RestartProofCheck.usedKey(p), signedMs: Self.now - 60_000, .beforeLaunch))
    let r = AgentRequest(controlId: "c1", ts: Self.now, proof: .present(p))
    #expect(
      AgentRecovery.asker(r, nowMs: Self.now, launchedAtMs: Self.now - 30_000, pinnedKey: { _ in phone.key.publicKey }, isUsed: { _ in false })
        == .clockOff(usedKey: RestartProofCheck.usedKey(p), .beforeLaunch))
    // a forged signature with a bad time is still a forgery: the signature comes first
    var forged = phone.proof(controlId: "c1", tsMs: Self.now - 3_600_000)
    forged.osig = Phone().sign(forged.signed, as: phone.id)
    #expect(Self.verify(forged, phone: phone) == .no(.signature))
  }

  @Test func signedTextThatIsNotExactlyOneCanonicalObjectIsRefused() throws {
    let phone = Phone()
    let good = String(decoding: phone.frame(controlId: "c1", tsMs: Self.now), as: UTF8.self)
    let sign = { (t: Data) in RestartProof(deviceId: phone.id, osig: phone.sign(t), signed: t) }
    #expect(Self.verify(sign(Data(good.utf8)), phone: phone) != .no(.frame), "control: the canonical text passes")
    // control_id twice: the second names another request
    let dup = good.replacingOccurrences(of: #""control_id":"c1""#, with: #""control_id":"c1","control_id":"c2""#)
    #expect(dup != good)
    #expect(Self.verify(sign(Data(dup.utf8)), phone: phone) == .no(.frame), "duplicate key")
    let dupSame = good.replacingOccurrences(of: #""control_id":"c1""#, with: #""control_id":"c2","control_id":"c1""#)
    #expect(Self.verify(sign(Data(dupSame.utf8)), phone: phone) == .no(.frame), "duplicate key, the last one right")
    #expect(Self.verify(sign(Data((good + "{}").utf8)), phone: phone) == .no(.frame), "trailing object")
    #expect(Self.verify(sign(Data((good + " ").utf8)), phone: phone) == .no(.frame), "trailing space")
    #expect(Self.verify(sign(Data([0xEF, 0xBB, 0xBF]) + Data(good.utf8)), phone: phone) == .no(.frame), "byte-order mark")
    #expect(Self.verify(sign(Data(good.replacingOccurrences(of: ",", with: ", ").utf8)), phone: phone) == .no(.frame), "white space")
    let parsed = try #require((try? JSONSerialization.jsonObject(with: Data(good.utf8))) as? [String: Any])
    #expect(RestartProofCheck.canonical(parsed) == Data(good.utf8))
  }

  @Test func theSameProofTwiceIsUsedAndTheKeyIsTheSignedBytesNotTheSpelling() throws {
    let phone = Phone()
    let p = phone.proof(controlId: "c1", tsMs: Self.now)
    let key = RestartProofCheck.usedKey(p)
    #expect(key.hasPrefix("restart|"), "its own namespace beside the dialog proofs'")
    #expect(Self.verify(p, phone: phone, used: [key]) == .no(.used))
    var again = p
    again.osig = phone.sign(p.signed)  // ECDSA: a fresh signature over the same bytes is spelled differently
    #expect(again.osig != p.osig)
    #expect(Self.verify(again, phone: phone, used: [key]) == .no(.used))
    // on disk, through the store the dialog proofs use: survives a relaunch, and stays capped
    let dir = TestTemp.base + "rproof-used-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/restart-proofs-used.json"
    let rec = DialogProofsUsed.record(key, memory: [], path: path) { true }
    #expect(rec.written)
    #expect(DialogProofsUsed.contains(key, memory: [], path: path), "a fresh process reads it back")
    var memory = rec.memory
    for k in 0..<100 { memory = DialogProofsUsed.record("restart|\(k)", memory: memory, path: path) { true }.memory }
    #expect(DialogProofsUsed.read(path: path).count == DialogProofsUsed.keep, "bounded")
  }

  @Test func aFileOverTheCapIsNotARequestAtAll() throws {
    let dir = TestTemp.base + "rproof-big-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/agent-request.json"
    let pad = String(repeating: "A", count: AgentRequest.maxBytes)
    try #"{"v":1,"control_id":"c1","action":"restart","ts":1,"proof":{"device_id":"d_rjxnk4xufxem5xago5zd","osig":"x","signed_b64url":"\#(pad)"}}"#
      .write(toFile: path, atomically: true, encoding: .utf8)
    #expect(AgentRequestFile.read(path: path) == .invalid)
    // control: the real fixture, under the cap, reads
    try Self.data("agent-request-owner.json").write(to: URL(fileURLWithPath: path))
    #expect(AgentRequestFile.read(path: path).request != nil)
  }
}

extension AgentRequestFile {
  static func parseForTest(_ d: Data) -> AgentRequestFile { AgentRequest.parse(d).map { .request($0) } ?? .invalid }
}
