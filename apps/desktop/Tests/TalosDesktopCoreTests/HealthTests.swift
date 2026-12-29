import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("BridgeStatus")
struct BridgeStatusTests {
  @Test func exactly45SecondsOldAndFutureStampsAreNotHealthy() {
    func st(_ at: Date) -> BridgeStatus {
      BridgeStatus(pid: 1, mode: .live, relayConnected: true, lastConnectAt: nil, lastCloseCode: nil, queueDepth: 0, permissionRelay: false, updatedAt: at)
    }
    let t = Date(timeIntervalSince1970: 1_000_000)
    #expect(st(t.addingTimeInterval(-44)).health(now: t, pidAlive: { _ in true }) == .healthy)
    #expect(st(t.addingTimeInterval(-45)).health(now: t, pidAlive: { _ in true }) == .stale)
    #expect(st(t.addingTimeInterval(3600)).health(now: t, pidAlive: { _ in true }) == .stale)
    #expect(st(t.addingTimeInterval(2)).health(now: t, pidAlive: { _ in true }) == .healthy, "small clock skew is fine")
  }
}

@Suite("NotificationPolicy")
struct NotificationPolicyTests {
  @Test func aBannerBodyIsOneOfThePushPhrasesOrNewActivity() {
    func body(_ b: String) -> String? {
      NotificationPolicy.web(title: "Talos", body: b, navigate: "/", tag: nil, windowIsKey: false)?.body
    }
    #expect(body("New reply in General") == "New reply in General")
    #expect(body("the biopsy came back") == "New activity")
  }

  @Test func webNotificationsRefuseOutOfAppTargetsAndAreCapped() {
    #expect(NotificationPolicy.web(title: "T", body: "b", navigate: "/media/x", tag: nil, windowIsKey: false) == nil)
    #expect(NotificationPolicy.web(title: "T", body: "b", navigate: "https://evil.example", tag: nil, windowIsKey: false) == nil)
    let n = NotificationPolicy.web(
      title: String(repeating: "t", count: 500), body: String(repeating: "b", count: 500), navigate: "/", tag: nil,
      windowIsKey: false)
    #expect(n?.title.count == 40 && n?.body == "New activity")
  }
}

@Suite("QuietWindow")
struct QuietWindowTests {
  func cfg(_ s: String, _ e: String, tz: String = "Etc/GMT+5") -> Data {
    Data("{\"quiet_window\":{\"start\":\"\(s)\",\"end\":\"\(e)\"},\"timezone\":\"\(tz)\"}".utf8)
  }
  // 2026-01-06 01:00 UTC = 20:00 on 2026-01-05 in a fixed UTC-5 zone (no DST)
  let eightPM = Date(timeIntervalSince1970: 1_767_661_200)

  @Test func theOwnersTimeZoneDecides() throws {
    let utc = try #require(QuietWindow.read(cfg("19:00", "21:00", tz: "UTC")))
    #expect(!utc.isQuiet(eightPM))  // 01:00 UTC
  }
}
