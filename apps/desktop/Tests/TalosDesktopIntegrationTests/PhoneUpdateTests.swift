import CryptoKit
import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// "Update Mac" on the phone (#1672), on AutoUpdaterTests' rig: the owner's signed tap for the version that is ready is the owner's Update
/// now, except that it waits for the agent. Anything else moves nothing.
@Suite("Update Mac from the phone", .serialized)
struct PhoneUpdateTests {
  typealias Rig = AutoUpdaterTests.Rig

  struct Phone {
    let key = P256.Signing.PrivateKey()
    var id: String { DeviceKeys.deviceId(of: key.publicKey) }
    func b64url(_ d: Data) -> String {
      d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    func pair(_ r: Rig) throws {
      let x = key.publicKey.x963Representation
      let jwk = ["kty": "EC", "crv": "P-256", "x": b64url(x.subdata(in: 1..<33)), "y": b64url(x.subdata(in: 33..<65))]
      let d = try JSONSerialization.data(withJSONObject: ["devices": [["id": id, "name": "Alex's phone", "pubkey_jwk": jwk]]])
      try d.write(to: URL(fileURLWithPath: r.home + "/devices.json"))
    }
    /// What the bridge writes for a tap. `fileAction`: the file claims another action than was signed.
    /// `ago`: signed this many seconds before it arrives.
    func tap(
      _ r: Rig, _ u: AutoUpdater, _ action: String, _ version: String, id c: String, fileAction: String? = nil, ago: Double = 0
    ) throws -> String? {
      let signed = try JSONSerialization.data(
        withJSONObject: [
          "v": 1, "type": "agent.recover", "id": "01KA00000000000000000000F1", "ts": ISOTime.string(Date().timeIntervalSince1970 - ago),
          "control_id": c, "action": action, "update_version": version, "device_id": id,
        ], options: [.sortedKeys, .withoutEscapingSlashes])
      let digest = SHA256.hash(data: signed).map { String(format: "%02x", $0) }.joined()
      let osig = b64url(try key.signature(for: Data("talos-owner/v1\n\(id)\n\(digest)".utf8)).rawRepresentation)
      let proof = ["device_id": id, "osig": osig, "signed_b64url": b64url(signed)]
      let o: [String: Any] = ["v": 1, "control_id": c, "action": fileAction ?? action, "ts": 1, "proof": proof]
      try AtomicFile.write(try JSONSerialization.data(withJSONObject: o), to: u.dir + "/" + PhoneUpdateRequest.fileName, mode: 0o600)
      u.queue.sync {
        u.phone.since = 0
        u.phone.on = true
        u.phoneLook()
      }
      let s = try JSONDecoder().decode(PhoneUpdateStatus.self, from: Data(contentsOf: URL(fileURLWithPath: u.dir + "/" + PhoneUpdateStatus.fileName)))
      #expect(s.asked?.control_id == c)
      return s.asked.map { "\($0.outcome.rawValue) \(s.state.rawValue) \(s.version ?? "-")" }
    }
  }

  @Test func theOwnersTapWaitsForTheAgentAndCanBeCancelled() throws {
    let r = try Rig(); try r.publish()
    r.busy.set(["main running"])
    let u = r.updater(realSwap: true)
    u.tick()
    let phone = Phone()
    #expect(try phone.tap(r, u, "update_mac", "1.5.0", id: "c0") == "not_yours ready 1.5.0", "a phone that is not paired")
    try phone.pair(r)
    #expect(try phone.tap(r, u, "update_mac", "1.6.0", id: "c1") == "not_ready ready 1.5.0", "only the version the owner saw")
    #expect(try phone.tap(r, u, "cancel_mac_update", "1.5.0", id: "c2", fileAction: "update_mac") == "not_yours ready 1.5.0")
    #expect(try phone.tap(r, u, "update_mac", "1.5.0", id: "c3") == "taken waiting 1.5.0")
    for _ in 0..<10 { AutoUpdaterCheckNowTests.step(r, u) }
    #expect(r.head() == r.a, "five minutes on, the agent's turn is not cut off")
    #expect(try phone.tap(r, u, "cancel_mac_update", "1.5.0", id: "c4") == "taken ready 1.5.0")
    #expect(try phone.tap(r, u, "update_mac", "1.5.0", id: "c6", ago: 60) == "clock ready 1.5.0", "held back: it can't undo a later Cancel")
    r.busy.set([])
    for _ in 0..<3 { AutoUpdaterCheckNowTests.step(r, u) }
    #expect(r.head() == r.a, "cancelled: it does not go in a minute later by itself")
    #expect(try phone.tap(r, u, "update_mac", "1.5.0", id: "c5") == "taken waiting 1.5.0")
    for _ in 0..<3 {
      #expect(r.spawns.get().isEmpty)
      r.clock.edit { $0 += PhoneUpdateBox.lookEvery }
      u.queue.sync { u.phoneLook() }
    }
    #expect(r.head() == r.b && r.spawns.get().count == 1, "quiet: it goes in")
  }

  @Test func theMacsInstallAfterThePhonesTapIsNotIgnored() throws {
    let r = try Rig(); try r.publish()
    r.busy.set(["main running"])
    let u = r.updater(realSwap: true)
    u.tick()
    let phone = Phone(); try phone.pair(r)
    #expect(try phone.tap(r, u, "update_mac", "1.5.0", id: "c1") == "taken waiting 1.5.0")
    u.updateNow()
    u.queue.sync {}
    #expect(FileManager.default.fileExists(atPath: u.ownerAskedPath))
  }

  @Test func aVersionThatWentBackIsNotOfferedOnThePhoneForAWeek() {
    func of(_ s: UpdateStatus, _ installed: String, ago: Double) -> String {
      let p = PhoneUpdateStatus.of(s, installed: installed, skipped: ["1.5.0": 1_000_000 - ago], now: 1_000_000, asked: nil)
      return "\(p.state.rawValue) \(p.version ?? "-")"
    }
    #expect(of(.idle, "1.4.0", ago: 60) == "went_back 1.5.0")
    #expect(of(.ready(version: "1.5.0"), "1.4.0", ago: 6 * 24 * 3600) == "none -", "for as long as the Mac skips it")
    #expect(of(.ready(version: "1.5.0"), "1.4.0", ago: 8 * 24 * 3600) == "ready 1.5.0")
    #expect(of(.ready(version: "1.6.0"), "1.4.0", ago: 60) == "ready 1.6.0")
    #expect(of(.idle, "1.5.0", ago: 60) == "none -", "it runs now")
    let failed = UpdateStatus.failed(line: "busy", logPath: "log")
    let held = PhoneUpdateStatus.of(failed, installed: "1.4.0", skipped: [:], now: 1, asked: nil, waiting: "1.5.0")
    #expect(held.state == .held, "still waiting on the Mac, so the phone doesn't say it failed")
  }
}
