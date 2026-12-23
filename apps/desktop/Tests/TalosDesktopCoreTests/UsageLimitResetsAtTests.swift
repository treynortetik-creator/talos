import Foundation
import Testing
@testable import TalosDesktopCore

/// `needs_you.resets_at` (protocol WorkerNeedsYou.resets_at): the usage-limit screen's reset as an instant, the next such moment after the
/// screen was read, in the zone the screen names, else the Mac's own; absent when it does not parse. The zones here are examples only.
@Suite("The usage-limit reset as an instant")
struct UsageLimitResetsAtTests {
  static let paris = TimeZone(identifier: "Europe/Paris")!
  static let tokyo = TimeZone(identifier: "Asia/Tokyo")!
  static let minus5 = TimeZone(identifier: "Etc/GMT+5")!

  func utc(_ s: String) -> Date { Date(timeIntervalSince1970: ISOTime.parse(s)!) }
  func at(_ resets: String?, _ read: String, _ zone: TimeZone = minus5) -> String? {
    UsageLimitScreen.resetsAt(resets, after: utc(read), zone: zone).map { ISOTime.string($0.timeIntervalSince1970) }
  }

  @Test func aClockTimeIsTheNextOneInTheZoneTheScreenNames() {
    // 11:00 in Paris (UTC+1 in November): 4pm is later the same day
    #expect(at("4pm (Europe/Paris)", "2026-11-13T10:00:00Z") == "2026-11-13T15:00:00.000Z")
    // the Mac's zone does not matter when the screen names one
    #expect(at("4pm (Europe/Paris)", "2026-11-13T10:00:00Z", Self.tokyo) == "2026-11-13T15:00:00.000Z")
    // summer time in Paris (UTC+2)
    #expect(at("Jul 3, 4pm (Europe/Paris)", "2026-07-01T00:00:00Z") == "2026-07-03T14:00:00.000Z")
  }

  @Test func pastTheTimeTodayIsTomorrowAcrossMidnight() {
    // 22:30 in Paris: 4pm has gone, so it is tomorrow's, across the local midnight
    #expect(at("4pm (Europe/Paris)", "2026-11-13T21:30:00Z") == "2026-11-14T15:00:00.000Z")
    // 23:50 in Tokyo, reset at 1:30am: ten past midnight later, the next local day
    #expect(at("1:30am (Asia/Tokyo)", "2026-11-13T14:50:00Z") == "2026-11-13T16:30:00.000Z")
    // read at the very moment: it is still that moment (the hour's grace, as the bridge has it)
    #expect(at("4pm (Europe/Paris)", "2026-11-13T15:00:00Z") == "2026-11-13T15:00:00.000Z")
    // a dated reset already past this year is next year's
    #expect(at("Jan 2, 9am (Asia/Tokyo)", "2026-11-13T00:00:00Z") == "2027-01-02T00:00:00.000Z")
    // a 24-hour clock
    #expect(at("15:10 (Asia/Tokyo)", "2026-11-13T00:00:00Z") == "2026-11-13T06:10:00.000Z")
  }

  @Test func whatDoesNotNameAMomentHasNone() {
    for r: String? in [nil, "", "Aug 8", "Feb 30, 4pm", "soon", "13pm", "25:00", "in 3 hours"] {
      #expect(at(r, "2026-11-13T00:00:00Z") == nil, "\(String(describing: r))")
    }
    // an unknown zone in brackets is not the screen's zone: the Mac's own is used (the Info never keeps one the system does not know)
    #expect(at("4pm (Mars/Olympus)", "2026-11-13T00:00:00Z", Self.minus5) == "2026-11-13T21:00:00.000Z")
  }

  @Test func theWorkersFileKeepsItAndDropsABadOneAlone() throws {
    let e = try JSONDecoder().decode(
      WorkersFile.NeedsYou.self, from: Data(#"{"kind":"usage limit","since":"2026-11-13T00:00:00.000Z","resets_at":"2026-11-13T15:00:00.000Z"}"#.utf8))
    #expect(e.resets_at == "2026-11-13T15:00:00.000Z")
    let back = try JSONDecoder().decode(WorkersFile.NeedsYou.self, from: JSONEncoder().encode(e))
    #expect(back == e)
    for bad in [#"42"#, #""tomorrow""#, #"{"x":1}"#] {
      let n = try JSONDecoder().decode(
        WorkersFile.NeedsYou.self, from: Data(#"{"kind":"usage limit","since":"2026-11-13T00:00:00.000Z","resets_at":\#(bad)}"#.utf8))
      #expect(n.kind == "usage limit" && n.resets_at == nil, "\(bad): the field goes, the needs-you stays")
    }
    // an older file has none, and none is written for one that has none
    let old = try JSONDecoder().decode(WorkersFile.NeedsYou.self, from: Data(#"{"kind":"folder trust","since":"2026-11-13T00:00:00.000Z"}"#.utf8))
    #expect(old.resets_at == nil)
    #expect(!String(decoding: try JSONEncoder().encode(old), as: UTF8.self).contains("resets_at"))
  }
}
