import Foundation
import Testing

@testable import TalosDesktopCore

// #1362 item 4: Connect this Mac is offered for a window signed in as a device this Mac has not pinned.

@Suite("Which device this Mac has pinned")
struct PinnedDevicesTests {
  private let id = "d_abcdefghijklmnopqrst"
  private func json(_ entries: String) -> Data { Data(#"{"devices":[\#(entries)]}"#.utf8) }

  @Test func aListedDeviceIsPinned() { #expect(PinnedDevices.contains(id: id, devicesJson: json(#"{"id":"\#(id)"}"#)) == true) }

  @Test func aRevokedDeviceIsNot() {
    #expect(PinnedDevices.contains(id: id, devicesJson: json(#"{"id":"\#(id)","revoked_at":"2026-12-01T00:00:00Z"}"#)) == false)
  }

  @Test func aNullRevokedAtIsStillPinned() {
    #expect(PinnedDevices.contains(id: id, devicesJson: json(#"{"id":"\#(id)","revoked_at":null}"#)) == true)
  }

  @Test func anIdThatIsNotInTheFileIsNot() {
    #expect(PinnedDevices.contains(id: id, devicesJson: json(#"{"id":"d_zzzzzzzzzzzzzzzzzzzz"}"#)) == false)
    #expect(PinnedDevices.contains(id: id, devicesJson: json("")) == false)
  }

  @Test func aMissingFileIsNot() { #expect(PinnedDevices.contains(id: id, devicesJson: nil) == false) }

  @Test func aGarbledFileIsUnknownNotUnpinned() {
    #expect(PinnedDevices.contains(id: id, devicesJson: Data("{not json".utf8)) == nil)
    #expect(PinnedDevices.contains(id: id, devicesJson: Data(#"{"devices":"x"}"#.utf8)) == nil)
    #expect(PinnedDevices.contains(id: id, devicesJson: Data("[]".utf8)) == nil)
  }

  @Test func theFileInAHomeIsReadWithTheSameAnswers() throws {
    let home = NSTemporaryDirectory() + "talos-testtemp-\(getpid())-pinned-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: home) }
    #expect(PinnedDevices.contains(id: id, home: home) == false)  // no file
    try json(#"{"id":"\#(id)"}"#).write(to: URL(fileURLWithPath: home + "/devices.json"))
    #expect(PinnedDevices.contains(id: id, home: home) == true)
    try Data("garbage".utf8).write(to: URL(fileURLWithPath: home + "/devices.json"))
    #expect(PinnedDevices.contains(id: id, home: home) == nil)
  }
}

@Suite("When Connect this Mac is offered")
struct ConnectOfferTests {
  private let pages: [PageState] = [.loading, .signedIn, .signedOut, .unreachable]
  private let pins: [Bool?] = [true, false, nil]

  /// All 4 page states times the 3 answers: only a signed-out window, or a signed-in one known to be unpinned.
  @Test func theWholeTable() {
    for page in pages {
      for pinned in pins {
        let want: Bool
        switch page {
        case .signedOut: want = true
        case .signedIn: want = pinned == false
        case .loading, .unreachable: want = false
        }
        #expect(ConnectOffer.show(page: page, devicePinned: pinned) == want, "\(page) \(String(describing: pinned))")
      }
    }
  }

  @Test func theRowsSpelledOut() {
    #expect(ConnectOffer.show(page: .signedOut, devicePinned: true))
    #expect(ConnectOffer.show(page: .signedOut, devicePinned: false))
    #expect(ConnectOffer.show(page: .signedOut, devicePinned: nil))
    #expect(!ConnectOffer.show(page: .signedIn, devicePinned: true))
    #expect(ConnectOffer.show(page: .signedIn, devicePinned: false))
    #expect(!ConnectOffer.show(page: .signedIn, devicePinned: nil))
    for p in pins {
      #expect(!ConnectOffer.show(page: .loading, devicePinned: p))
      #expect(!ConnectOffer.show(page: .unreachable, devicePinned: p))
    }
  }

  @Test func onlyAnUnpinnedSignedInWindowIsSignedOutFirst() {
    for page in pages {
      for pinned in pins {
        #expect(ConnectOffer.signsOutFirst(page: page, devicePinned: pinned) == (page == .signedIn && pinned == false))
      }
    }
  }

  @Test func thePhoneAndMacPanelFollowsTheSameRule() {
    #expect(SignInHelp.offer(hasRelay: true, page: .signedIn, devicePinned: false) == .button)
    #expect(SignInHelp.offer(hasRelay: true, page: .signedIn, devicePinned: true) == .signedIn)
    #expect(SignInHelp.offer(hasRelay: true, page: .signedIn, devicePinned: nil) == .signedIn)
    #expect(SignInHelp.offer(hasRelay: true, page: .signedIn) == .signedIn)
    #expect(SignInHelp.offer(hasRelay: true, page: .signedOut, devicePinned: nil) == .button)
    #expect(SignInHelp.offer(hasRelay: true, page: .unreachable, devicePinned: false) == .unreachable)
    #expect(SignInHelp.offer(hasRelay: true, page: .loading, devicePinned: false) == .connecting)
    #expect(SignInHelp.offer(hasRelay: false, page: .signedIn, devicePinned: false) == .needsRelay)
  }
}
