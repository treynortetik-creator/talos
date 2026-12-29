import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("BridgeStatus")
struct BridgeStatusTests {
  @Test func exactly45SecondsOldAndFutureStampsAreNotHealthy() {
    func st(_ at: Date) -> BridgeStatus {
      BridgeStatus(pid: 1, mode: .live, relayConnected: true, lastCloseCode: nil, queueDepth: 0, permissionRelay: false, updatedAt: at)
    }
    let t = Date(timeIntervalSince1970: 1_000_000)
    #expect(st(t.addingTimeInterval(-44)).health(now: t, pidAlive: { _ in true }) == .healthy)
    #expect(st(t.addingTimeInterval(-45)).health(now: t, pidAlive: { _ in true }) == .stale)
    #expect(st(t.addingTimeInterval(3600)).health(now: t, pidAlive: { _ in true }) == .stale)
    #expect(st(t.addingTimeInterval(2)).health(now: t, pidAlive: { _ in true }) == .healthy, "small clock skew is fine")
  }
}

/// The times in signed approvals are read with these too.
@Suite("ISOTime")
struct ISOTimeTests {
  @Test func theKeptFormattersReadEveryTextAsNewOnesDo() {
    func new(_ s: String, _ options: ISO8601DateFormatter.Options) -> Date? {
      let f = ISO8601DateFormatter()
      f.formatOptions = options
      return f.date(from: s)
    }
    let day = "2026-11-07T10:00:09"
    for end in ["Z", ".5Z", ".123Z", ".123456Z", "+05:30", ".25-0700", "", ".Z", " Z", "z", "Zx"] + ["", "soon", "2026-11-07", "2026-13-40T25:61:61Z"] {
      for s in [end, day + end] {
        #expect(ISOTime.date(s) == new(s, [.withInternetDateTime, .withFractionalSeconds]) ?? new(s, .withInternetDateTime), "\(s)")
      }
    }
    #expect(ISOTime.parse(day + ".5Z") == 1_794_045_609.5 && ISOTime.parse("soon") == nil)
  }
}

@Suite("NotificationPolicy")
struct NotificationPolicyTests {
  @Test func aBannerBodyIsOneOfThePushPhrasesOrNewActivity() {
    func body(_ b: String) -> String? { NotificationPolicy.web(title: "Talos", body: b, navigate: "/", tag: nil, windowIsKey: false)?.body }
    #expect(body("New reply in General") == "New reply in General")
    #expect(body("the biopsy came back") == "New activity")
  }

  @Test func webNotificationsRefuseOutOfAppTargetsAndAreCapped() {
    #expect(NotificationPolicy.web(title: "T", body: "b", navigate: "/media/x", tag: nil, windowIsKey: false) == nil)
    #expect(NotificationPolicy.web(title: "T", body: "b", navigate: "https://evil.example", tag: nil, windowIsKey: false) == nil)
    let long = { (c: Character) in String(repeating: c, count: 500) }
    let n = NotificationPolicy.web(title: long("t"), body: long("b"), navigate: "/", tag: nil, windowIsKey: false)
    #expect(n?.title.count == 40 && n?.body == "New activity")
  }
}

@Suite("QuietWindow")
struct QuietWindowTests {
  @Test func theOwnersTimeZoneDecides() throws {
    func quiet(_ zone: String) -> QuietWindow? {
      QuietWindow.read(Data("{\"quiet_window\":{\"start\":\"19:00\",\"end\":\"21:00\"},\"timezone\":\"\(zone)\"}".utf8))
    }
    let at = Date(timeIntervalSince1970: 1_767_661_200)  // 2026-01-06 01:00 UTC = 20:00 on 2026-01-05 in UTC-5
    #expect(try #require(quiet("Etc/GMT+5")).isQuiet(at))
    #expect(!(try #require(quiet("UTC")).isQuiet(at)))
  }
}
