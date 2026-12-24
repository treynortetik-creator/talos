import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("EnrollOutput and DevicesList")
struct EnrollOutputTests {
  let relay = RelayOrigin("https://relay.example.com")
  let code = "0123456789ABCDEFGHJKMNPQRS"
  var banner: String {
    "Open this link on the device you want to add (it works once, for 10 minutes):\r\n"
  }

  @Test func readsTheLinkTheCliPrints() {
    var o = EnrollOutput(relay: relay)
    o.feed(banner + "https://relay.example.com/enroll#\(code)\r\nWaiting for the device… (Ctrl-C to stop)\r\n")
    #expect(o.result == .code(code))
  }

  @Test func aLinkSplitAcrossChunksAndColoredText() {
    var o = EnrollOutput(relay: relay)
    o.feed("\u{1B}[1mhttps://relay.example.com/enr")
    #expect(o.result == .none)
    o.feed("oll#0123456789ABC")
    o.feed("DEFGHJKMNPQRS\u{1B}[0m\r\n")
    #expect(o.result == .code(code))
  }

  // MARK: the phone's QR and its time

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

  /// The Mac's name comes on a line of its own (the phone link line stays as older Mac apps read it); one that is not plain text is left out and the link still pairs.
  @Test func theMacsNameRidesInThePhoneLinkAndABadOneDropsOut() {
    let base = "https://relay.example.com/enroll#\(code)&fp=\(Self.fp)"
    var named = PairingSession(relay: relay, deviceName: nil)
    #expect(named.update(screen: Self.phoneScreen(base) + "Mac name for the Talos phone app: Studio%20Mac\n") == code)
    #expect(named.link == base + "&name=Studio%20Mac")
    var bad = PairingSession(relay: relay, deviceName: nil)
    #expect(bad.update(screen: Self.phoneScreen(base) + "Mac name for the Talos phone app: <b>x</b>\n") == code)
    #expect(bad.link == base)
  }

  @Test func aPhoneLineThatIsNotWholeOrNotOursAddsNothing() {
    let plain = "https://relay.example.com/enroll#\(code)"
    for bad in ["\(plain)&fp=short", "\(plain)&fp=\(Self.fp)&fp=\(Self.fp)", "https://evil.example/enroll#\(code)&fp=\(Self.fp)"] {
      var s = PairingSession(relay: relay, deviceName: nil)
      _ = s.update(screen: "\(plain)\nFor the Talos phone app: \(bad)\n")
      #expect(s.link == plain, "\(bad)")
    }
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

  @Test func twoDifferentLinksSendNothing() {
    var o = EnrollOutput(relay: relay)
    o.feed("https://relay.example.com/enroll#\(code)\nhttps://relay.example.com/enroll#0123456789ABCDEFGHJKMNPQR1\n")
    #expect(o.result == .ambiguous)
  }

  @Test func aLinkForAnotherRelayIsIgnored() {
    var o = EnrollOutput(relay: relay)
    o.feed("https://evil.example/enroll#\(code)\n")
    #expect(o.result == .none)
  }

  @Test func devicesListAndForget() {
    let a = "d_" + String(repeating: "a", count: 20)
    let b = "d_" + String(repeating: "b", count: 20)
    let c = "d_" + String(repeating: "c", count: 20)
    let text = """
      \(a)  pinned   Mac app  [word one two three]  2026-10-30T12:00:00Z
      \(b)  pinned   iPhone (Home Screen)  [x y z w]  2026-10-30T12:00:00Z
      \(c)  REVOKED  Mac app  [x y z w]
      not a device line
      d_bad  pinned  Mac app
      """
    let list = DevicesList.parse(text)
    #expect(list.count == 3)
    #expect(DevicesList.macAppIds(list) == [a])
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

  @Test func twoLinksOnTheScreenSendNothing() {
    var s = PairingSession(relay: relay)
    let two = "https://relay.example.com/enroll#\(code)\nhttps://relay.example.com/enroll#0123456789ABCDEFGHJKMNPQR1\n"
    #expect(s.update(screen: two) == nil)
    #expect(s.ambiguous)
    #expect(!s.sent)
  }

  @Test func aSecondDifferentLinkAfterTheFirstWasSentStillSendsNothingMore() {
    var s = PairingSession(relay: relay)
    #expect(s.update(screen: "https://relay.example.com/enroll#\(code)") == code)
    #expect(s.update(screen: "https://relay.example.com/enroll#0123456789ABCDEFGHJKMNPQR1") == nil)
  }

  @Test func wrappedRowsJoinIntoOneLink() {
    let link = "https://a-very-long-relay-host-name-for-testing.up.example.net/enroll#\(code)"
    let rows: [(text: String, wrapped: Bool)] = [
      ("Open this link:", false), (String(link.prefix(80)), false), (String(link.dropFirst(80)), true), ("Waiting", false),
    ]
    var s = PairingSession(relay: RelayOrigin("https://a-very-long-relay-host-name-for-testing.up.example.net"))
    #expect(s.update(screen: ScreenText.join(rows)) == code)
  }
}
