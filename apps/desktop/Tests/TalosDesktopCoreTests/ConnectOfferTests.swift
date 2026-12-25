import Foundation
import Testing

@testable import TalosDesktopCore

// #1362 item 4: Connect this Mac is offered for a window signed in as a device this Mac has not pinned.

@Suite("Which device this Mac has pinned")
struct PinnedDevicesTests {
  private let id = "d_abcdefghijklmnopqrst"
  private func json(_ entries: String) -> Data { Data(#"{"devices":[\#(entries)]}"#.utf8) }

  @Test func aRevokedDeviceIsNot() {
    #expect(PinnedDevices.contains(id: id, devicesJson: json(#"{"id":"\#(id)","revoked_at":"2026-12-01T00:00:00Z"}"#)) == false)
  }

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

  /// Offered in a signed-out window and in a signed-in one known to be unpinned; only the latter is signed out first.
  @Test func theWholeTable() {
    for page in pages {
      for pinned in pins {
        let unpinned = page == .signedIn && pinned == false
        #expect(ConnectOffer.show(page: page, devicePinned: pinned) == (page == .signedOut || unpinned), "\(page) \(String(describing: pinned))")
        #expect(ConnectOffer.signsOutFirst(page: page, devicePinned: pinned) == unpinned, "\(page) \(String(describing: pinned))")
      }
    }
  }
}
