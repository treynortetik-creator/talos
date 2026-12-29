import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("EnrollOutput and DevicesList")
struct EnrollOutputTests {
  let relay = RelayOrigin("https://relay.example.com")
  let code = "0123456789ABCDEFGHJKMNPQRS"

  static let fp = "Yw3NKWbEM2aRElRIu7JbT_QSpJxzLbLIq8G4WBvXEN0"

  /// The screen `talos-app enroll --no-qr` leaves for a relay it can check.
  static func phoneScreen(_ link: String, until: String = "2026-12-22T12:10:00.000Z") -> String {
    let plain = link.components(separatedBy: "&fp=")[0]
    return "Open this link:\n\(plain)\nFor the Talos phone app: \(link)\nThis link works until: \(until)\nWaiting for the device\u{2026}\n"
  }

  struct Vectors: Decodable {
    struct Case: Decodable { var name: String; var link: String; var ok: Bool; var fp: String? }
    var cases: [Case]
  }

  /// One payload for every client: the QR is, to the letter, the link the iPhone app's own parser takes with a key fingerprint
  /// (the vector file is the one `EnrollLinkTests` in the iPhone app reads).
  @Test func thePhoneQRIsTheLinkTheIPhoneAppAccepts() throws {
    var root = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { root.deleteLastPathComponent() }
    let data = try Data(contentsOf: root.appendingPathComponent("packages/protocol/fixtures/enroll-link/vectors.json"))
    let vectors = try JSONDecoder().decode(Vectors.self, from: data)
    let vector = try #require(vectors.cases.first(where: { $0.name == "whole link with fp" }))
    #expect(vector.ok && vector.fp == Self.fp)
    var s = PairingSession(relay: RelayOrigin("https://relay.example"), deviceName: nil)
    #expect(s.update(screen: Self.phoneScreen(vector.link)) == code)
    #expect(s.link == vector.link)
  }

  @Test func twoFingerprintsOrTwoCodesSendNothing() {
    let other = String(repeating: "B", count: 43)
    var a = EnrollOutput(relay: relay)
    a.feed(Self.phoneScreen("https://relay.example.com/enroll#\(code)&fp=\(Self.fp)"))
    a.feed("For the Talos phone app: https://relay.example.com/enroll#\(code)&fp=\(other)\n")
    #expect(a.result == .ambiguous && a.fingerprint == nil)
    var b = EnrollOutput(relay: relay)
    b.feed("https://relay.example.com/enroll#\(code)\nFor the Talos phone app: https://relay.example.com/enroll#0123456789ABCDEFGHJKMNPQR1&fp=\(Self.fp)\n")
    #expect(b.result == .ambiguous)
  }

  @Test func theCodeStopsWhenTheProgramSaysAndNeverLaterThanACodeLives() throws {
    let end = try #require(EnrollOutput.date("2026-12-22T12:10:00.000Z"))
    let link = "https://relay.example.com/enroll#\(code)&fp=\(Self.fp)"
    func until(_ text: String, seen: Date) -> Date? {
      var s = PairingSession(relay: relay, deviceName: nil)
      _ = s.update(screen: Self.phoneScreen(link, until: text), now: seen)
      return s.expiresAt
    }
    #expect(until("2026-12-22T12:10:00.000Z", seen: end.addingTimeInterval(-300)) == end)
    let seen = end.addingTimeInterval(-900)
    #expect(until("2026-12-22T12:10:00.000Z", seen: end.addingTimeInterval(-599)) == end)  // read at once: the printed time, to the second
    #expect(until("2026-12-22T12:10:00.000Z", seen: seen) == seen.addingTimeInterval(600))
    #expect(until("soon", seen: seen) == seen.addingTimeInterval(595))
  }

  @Test func aLinkForAnotherRelayIsIgnored() {
    var o = EnrollOutput(relay: relay)
    o.feed("https://evil.example/enroll#\(code)\n")
    #expect(o.result == .none)
  }

  @Test func devicesListAndForget() {
    let mac = "d_aaaaaaaaaaaaaaaaaaaa"
    let list = DevicesList.parse("""
      \(mac)  pinned   Mac app  [word one two three]
      d_bbbbbbbbbbbbbbbbbbbb  pinned   iPhone (Home Screen)  [x y z w]
      d_cccccccccccccccccccc  REVOKED  Mac app  [x y z w]
      """)
    #expect(list.count == 3)
    #expect(DevicesList.macAppIds(list) == [mac])
  }
}

@Suite("PairingSession")
struct PairingSessionTests {
  let relay = RelayOrigin("https://relay.example.com")
  let code = "0123456789ABCDEFGHJKMNPQRS"

  @Test func sendsTheCodeExactlyOnceEvenWhenTheScreenIsReadAgainAndAgain() {
    var s = PairingSession(relay: relay)
    #expect(s.update(screen: "Open this link\n") == nil)
    let screen = "Open this link\nhttps://relay.example.com/enroll#\(code)\nWaiting for the device…\n"
    #expect(s.update(screen: screen) == code)
    for _ in 0..<5 { #expect(s.update(screen: screen) == nil) }
    #expect(s.sent)
  }
}
