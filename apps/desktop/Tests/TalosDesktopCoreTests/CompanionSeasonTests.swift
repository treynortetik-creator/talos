import Foundation
import Testing

@testable import TalosDesktopCore

/// The Christmas set on the desktop character: December 1 to 26 by the LOCAL calendar, behind the Seasonal looks switch, and a
/// broken set never costs the plain character. The calendar is injected so none of this reads the machine clock or zone.
@Suite("Companion season")
@MainActor
struct CompanionSeasonTests {
  static func cal(_ zone: String = "America/New_York") -> Calendar {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = TimeZone(identifier: zone)!
    return c
  }
  static func at(_ y: Int, _ m: Int, _ d: Int, _ h: Int = 12, _ min: Int = 0, zone: String = "America/New_York") -> Date {
    cal(zone).date(from: DateComponents(year: y, month: m, day: d, hour: h, minute: min))!
  }

  let bundle = URL(fileURLWithPath: "/App/Contents/Resources")
  let plain = "/App/Contents/Resources/companion"

  func locate(_ date: Date, seasonal: Bool = true, christmas: Bool = true, zone: String = "America/New_York") -> String? {
    CompanionAtlas.locate(
      bundleResources: bundle, environment: [:],
      exists: { $0.path == plain + "/companion.json" || (christmas && $0.path == plain + "/christmas/companion.json") },
      date: date, seasonal: seasonal, calendar: Self.cal(zone))?.path
  }

  @Test func decemberTenWithTheSetPresentIsChristmas() {
    #expect(locate(Self.at(2026, 12, 10)) == plain + "/christmas")
  }

  @Test func theWindowIsDecemberFirstToTwentySixthInclusive() {
    #expect(locate(Self.at(2026, 12, 1, 0, 0)) == plain + "/christmas")
    #expect(locate(Self.at(2026, 12, 26, 23, 59)) == plain + "/christmas")
    #expect(locate(Self.at(2026, 11, 30, 23, 59)) == plain)
    #expect(locate(Self.at(2026, 12, 27, 0, 0)) == plain)
    #expect(locate(Self.at(2026, 11, 30)) == plain)
    #expect(locate(Self.at(2026, 12, 27)) == plain)
  }

  @Test func theDayIsTheLocalDayNotUTC() {
    // 12-26 23:59 in New York is already 12-27 in UTC; 12-01 00:00 in Auckland is still 11-30 in UTC.
    #expect(locate(Self.at(2026, 12, 26, 23, 59), zone: "America/New_York") == plain + "/christmas")
    #expect(locate(Self.at(2026, 12, 1, 0, 0, zone: "Pacific/Auckland"), zone: "Pacific/Auckland") == plain + "/christmas")
    // The same instant read in a zone where it is 12-27 gives plain.
    #expect(locate(Self.at(2026, 12, 26, 23, 59), zone: "Pacific/Auckland") == plain)
  }

  @Test func seasonalOffOrNoChristmasFolderIsPlain() {
    #expect(locate(Self.at(2026, 12, 10), seasonal: false) == plain)
    #expect(locate(Self.at(2026, 12, 10), christmas: false) == plain)
  }

  @Test func theChristmasFolderAlsoComesFromTheEnvironmentFolder() {
    let r = CompanionAtlas.locate(
      bundleResources: nil, environment: ["TALOS_COMPANION_DIR": "/dev/art"],
      exists: { $0.path == "/dev/art/companion.json" || $0.path == "/dev/art/christmas/companion.json" },
      date: Self.at(2026, 12, 10), seasonal: true, calendar: Self.cal())
    #expect(r?.path == "/dev/art/christmas")
  }

  @Test func noArtAtAllIsStillNilInSeason() {
    let r = CompanionAtlas.locate(
      bundleResources: bundle, environment: [:], exists: { $0.path.hasSuffix("/christmas/companion.json") },
      date: Self.at(2026, 12, 10), seasonal: true, calendar: Self.cal())
    #expect(r == nil)
  }

  /// The controller re-runs this same function at the day change and at the wake and reloads when the folder differs; the
  /// controller itself needs windows, so the decision is what is tested here.
  @Test func theDayChangeFromTheTwentySixthToTheTwentySeventhPicksPlainAgain() {
    let before = locate(Self.at(2026, 12, 26, 23, 59))
    let after = locate(Self.at(2026, 12, 27, 0, 1))
    #expect(before == plain + "/christmas")
    #expect(after == plain)
    #expect(before != after, "the folder changed, so the controller reloads")
    #expect(locate(Self.at(2026, 12, 10, 8)) == locate(Self.at(2026, 12, 11, 8)), "inside the window nothing reloads")
  }

  // MARK: the real bundled art

  @Test func onDecemberTenTheRealBundledFolderLocatesChristmasAndItLoadsAtBothScalesAndSizes() throws {
    let res = URL(fileURLWithPath: companionResourcesDir).deletingLastPathComponent()
    let found = try #require(
      CompanionAtlas.locate(
        bundleResources: res, environment: [:], exists: { FileManager.default.fileExists(atPath: $0.path) },
        date: Self.at(2026, 12, 10), seasonal: true, calendar: Self.cal()))
    #expect(found.lastPathComponent == "christmas")
    #expect(found.deletingLastPathComponent().path == companionResourcesDir)
    for scale in [1, 2] {
      for mini in [false, true] {
        let r = LoadedAtlas.load(preferring: found, fallback: URL(fileURLWithPath: companionResourcesDir), scale: scale, mini: mini)
        #expect(r.directory == found, "\(scale)x mini \(mini)")
        #expect((try? r.result.get()) != nil, "\(scale)x mini \(mini)")
      }
    }
  }

  // MARK: loading with a fallback

  func tempRoot() throws -> URL {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent("talos-season-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    try FileManager.default.copyItem(at: URL(fileURLWithPath: companionFixtureDir), to: root.appendingPathComponent("companion"))
    return root.appendingPathComponent("companion")
  }

  @Test func aGoodChristmasSetLoadsInPlaceOfThePlainOne() throws {
    let plainDir = try tempRoot()
    let xmas = plainDir.appendingPathComponent("christmas")
    try FileManager.default.copyItem(at: URL(fileURLWithPath: companionFixtureDir), to: xmas)
    let r = LoadedAtlas.load(preferring: xmas, fallback: plainDir, scale: 1, mini: false)
    #expect(r.directory == xmas)
    #expect((try? r.result.get()) != nil)
  }

  @Test func aChristmasManifestThatFailsToLoadFallsBackToThePlainAtlas() throws {
    let plainDir = try tempRoot()
    let xmas = plainDir.appendingPathComponent("christmas")
    try FileManager.default.createDirectory(at: xmas, withIntermediateDirectories: true)
    try Data("not a manifest".utf8).write(to: xmas.appendingPathComponent("companion.json"))
    let r = LoadedAtlas.load(preferring: xmas, fallback: plainDir, scale: 1, mini: false)
    #expect(r.directory == plainDir)
    #expect((try? r.result.get()) != nil, "the plain character loads, so there is no art problem line")
  }

  @Test func aChristmasSheetThatIsMissingFallsBackToThePlainAtlas() throws {
    let plainDir = try tempRoot()
    let xmas = plainDir.appendingPathComponent("christmas")
    try FileManager.default.copyItem(at: URL(fileURLWithPath: companionFixtureDir), to: xmas)
    try FileManager.default.removeItem(at: xmas.appendingPathComponent("talos-1x.png"))
    let r = LoadedAtlas.load(preferring: xmas, fallback: plainDir, scale: 1, mini: false)
    #expect(r.directory == plainDir)
    #expect((try? r.result.get()) != nil)
  }

  @Test func aBrokenPlainSetStillReportsItsOwnError() throws {
    let plainDir = try tempRoot()
    try FileManager.default.removeItem(at: plainDir.appendingPathComponent("talos-1x.png"))
    let r = LoadedAtlas.load(preferring: plainDir, fallback: plainDir, scale: 1, mini: false)
    #expect(r.directory == plainDir)
    #expect(r.result.failureValueForTest == .missing(file: "talos-1x.png"))
  }
}

extension Result {
  fileprivate var failureValueForTest: Failure? {
    if case .failure(let e) = self { return e }
    return nil
  }
}
