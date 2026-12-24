import Foundation
import Testing
@testable import TalosDesktopCore

private func statusJSON(pid: Int = 4242, mode: String = "live", connected: Bool = true, updated: String) -> Data {
  Data(
    """
    {"v":1,"pid":\(pid),"instance":"i1","started_at":"2026-10-30T10:00:00Z","mode":"\(mode)",
     "relay":{"connected":\(connected),"last_connect_at":"2026-10-30T10:00:01Z","last_close_code":null},
     "queue_depth":2,"permission_relay":true,"updated_at":"\(updated)"}
    """.utf8)
}

@Suite("BridgeStatus")
struct BridgeStatusTests {
  let now = BridgeStatus.isoDate("2026-10-30T12:00:30Z")!
  let alive: (Int32) -> Bool = { _ in true }
  let dead: (Int32) -> Bool = { _ in false }

  @Test func healthyIsFreshAliveLiveAndConnected() throws {
    let s = try #require(BridgeStatus.decode(statusJSON(updated: "2026-10-30T12:00:10Z")))
    #expect(s.health(now: now, pidAlive: alive) == .healthy)
    #expect(s.queueDepth == 2 && s.permissionRelay)
  }

  @Test func relayDownSupersededAndHeadless() throws {
    let a = try #require(BridgeStatus.decode(statusJSON(connected: false, updated: "2026-10-30T12:00:20Z")))
    #expect(a.health(now: now, pidAlive: alive) == .relayDown)
    let b = try #require(BridgeStatus.decode(statusJSON(mode: "superseded", updated: "2026-10-30T12:00:20Z")))
    #expect(b.health(now: now, pidAlive: alive) == .superseded)
    let c = try #require(BridgeStatus.decode(statusJSON(mode: "headless", updated: "2026-10-30T12:00:20Z")))
    #expect(c.health(now: now, pidAlive: alive) == .headless)
  }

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

@Suite("HealthModel")
struct HealthModelTests {
  func icon(_ i: HealthModel.Inputs) -> HealthSummary.Icon { HealthModel.summarize(i).icon }

  @Test func fourIconStates() {
    #expect(icon(.init(session: .running(activity: "idle"), bridge: .healthy, relayReachable: true)) == .ok)
    #expect(icon(.init(session: .running(activity: "busy"), bridge: .healthy, relayReachable: true)) == .working)
    #expect(icon(.init(session: .running(activity: "idle"), badge: 2, bridge: .healthy, relayReachable: true)) == .needsYou)
    #expect(icon(.init(session: .running(activity: "idle"), sessionNeedsYou: true)) == .needsYou)
    #expect(icon(.init(session: .notStarted)) == .down)
    #expect(icon(.init(session: .stopped("crash loop"))) == .down)
    #expect(icon(.init(session: .running(activity: "idle"), bridge: .dead)) == .down)
    #expect(icon(.init(session: .running(activity: "idle"), bridge: nil)) == .unknown)
    #expect(icon(.init(session: .running(activity: "idle"), bridge: .healthy, relayReachable: false)) == .down)
    #expect(icon(.init(session: .blocked)) == .needsYou)
  }

  /// D4 review: unknown is neither fine nor down. Until the bridge writes status.json every Mac is in this state.
  @Test func noStatusFileIsUnknownNotFineAndNotDown() {
    let s = HealthModel.summarize(.init(session: .running(activity: "idle"), bridge: nil, relayReachable: true))
    #expect(s.icon == .unknown)
    #expect(s.lines.contains("Your Mac: checking"), "running, nothing reported yet: checking, not down")
    #expect(icon(.init(session: .running(activity: "busy"), bridge: nil, relayReachable: true)) == .unknown)
  }

  @Test func aRelayNotCheckedYetOrNotSetIsUnknownToo() {
    #expect(icon(.init(session: .running(activity: "idle"), bridge: .healthy, relayReachable: nil)) == .unknown)
    let s = HealthModel.summarize(.init(session: .running(activity: "idle"), bridge: .healthy, relayReachable: nil, relayConfigured: false))
    #expect(s.lines.contains("Talos server: not set up"))
  }

  @Test func aBridgeAbsentWhileStartingOrRestartingIsNotAnOutage() {
    #expect(icon(.init(session: .starting, bridge: .dead)) == .working)
    #expect(icon(.init(session: .restarting, bridge: .stale, relayReachable: true)) == .working)
  }

}

@Suite("NotificationPolicy")
struct NotificationPolicyTests {

  @Test func aBannerBodyIsOneOfThePushPhrasesOrNewActivity() {
    func body(_ b: String) -> String? {
      NotificationPolicy.web(title: "Talos", body: b, navigate: "/", tag: nil, windowIsKey: false)?.body
    }
    for good in ["New reply in General", "Needs you in a thread", "Answer ready in Work", "Overnight: 3 items", "Talos's Mac session stopped",
      "New device pinned", "New device connected", "Your scheduler needs you", "Talos's Mac is back", "New sign-in to Talos",
      "Sign-in on a device that did not prove its key", "Another Mac took over your Talos bridge",
      "Another Mac took over your Talos bridge at 09:41", "Another Mac took over your Talos bridge at 23:59"]
    {
      #expect(body(good) == good, "\(good)")
    }
    for bad in ["the biopsy came back", "New reply in General\nand more text", "New reply in " + String(repeating: "x", count: 60),
      "Hello from Dr Lee", "", "New reply", "Another Mac took over your Talos bridge at 24:00",
      "Another Mac took over your Talos bridge at 9:41", "New sign-in to Talos from Alex Example"]
    {
      #expect(body(bad) == "New activity", "\(bad.debugDescription)")
    }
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

  @Test func aWindowThatWrapsMidnight() throws {
    let q = try #require(QuietWindow.read(cfg("22:00", "06:00")))
    #expect(!q.isQuiet(eightPM))
    #expect(!q.isQuiet(eightPM.addingTimeInterval(90 * 60)))  // 21:30
    #expect(q.isQuiet(eightPM.addingTimeInterval(2 * 3600)))  // 22:00
    #expect(q.isQuiet(eightPM.addingTimeInterval(6 * 3600)))  // 02:00
    #expect(!q.isQuiet(eightPM.addingTimeInterval(11 * 3600)))  // 07:00
  }

  @Test func theOwnersTimeZoneDecides() throws {
    let utc = try #require(QuietWindow.read(cfg("19:00", "21:00", tz: "UTC")))
    #expect(!utc.isQuiet(eightPM))  // 01:00 UTC
  }

}
