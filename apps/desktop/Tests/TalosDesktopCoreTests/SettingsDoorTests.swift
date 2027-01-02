import Testing

@testable import TalosDesktopCore

@Suite("Settings… always opens something that works")
struct SettingsDoorTests {
  @Test func thePageOnlyWhereItCanShowThisMacElseThisAppsOwn() {
    // page state, server, shows This Mac, moved away, a part on screen, seconds since last chosen
    let cases: [(PageState, Bool, Bool, Bool, Bool, Double, SettingsDoor)] = [
      (.signedIn, true, true, false, false, 60, .page("/settings")), (.signedIn, true, false, false, false, 60, .cover),
      (.signedOut, true, true, false, false, 60, .cover), (.unreachable, true, true, false, false, 60, .cover),
      (.loading, true, false, false, false, 60, .waitThenCover), (.loading, false, false, false, false, 60, .cover),
      (.signedIn, false, true, false, false, 60, .cover), (.signedIn, true, true, true, false, 60, .cover),
      (.signedIn, true, true, false, false, 9, .cover), (.signedIn, true, true, false, true, 9, .page("/settings")),
    ]
    for (page, relay, serves, moved, part, since, want) in cases {
      let f = SettingsDoor.Facts(hasRelay: relay, servesMac: serves, moved: moved, partShows: part, sinceAsked: since, page: page)
      #expect(SettingsDoor.choose(tab: nil, f) == want, "\(page) \(relay) \(serves) \(moved) \(part) \(since)")
    }
    let up = SettingsDoor.Facts(hasRelay: true, servesMac: true, moved: false, partShows: false, sinceAsked: 60, page: .signedIn)
    #expect(SettingsDoor.choose(tab: "setup", up) == .page(SettingsDoor.path("setup")))
  }
}
