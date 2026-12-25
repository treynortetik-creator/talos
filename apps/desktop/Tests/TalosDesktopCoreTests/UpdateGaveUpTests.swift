import Foundation
import TalosTestSupport
import Testing

@testable import TalosDesktopCore

@Suite struct UpdateGaveUpTests {
  @Test func speaksOnceAndOnlyForAFreshGivenUpUpdate() throws {
    let dir = TestTemp.base + "talos-gave-up-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let result = #"{"v":1,"ok":false,"step":"swap","why":"rollback_failed","restored":false}"#
    try Data(result.utf8).write(to: URL(fileURLWithPath: dir + "/result.json"))
    #expect(!UpdateGaveUp.claim(folder: dir, now: Date()))  // no mark: the guard still tries
    try Data().write(to: URL(fileURLWithPath: dir + "/gave-up"))
    #expect(!UpdateGaveUp.claim(folder: dir, now: Date(timeIntervalSinceNow: 3600)))
    #expect(UpdateGaveUp.claim(folder: dir, now: Date()))
    #expect(!UpdateGaveUp.claim(folder: dir, now: Date()))
  }
}
