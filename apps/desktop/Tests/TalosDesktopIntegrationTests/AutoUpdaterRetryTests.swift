import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

@Suite("Update retries interrupted downloads")
struct AutoUpdaterRetryTests {
  typealias Rig = AutoUpdaterTests.Rig
  typealias Box = AutoUpdaterTests.Box

  @Test func aBrokenDownloadIsRetriedWithoutWaitingForAnotherRelease() throws {
    let r = try Rig()
    try r.publish()
    let down = Box(true)
    let u = r.updater(hooks: { h in
      let download = h.download
      h.download = { url, path, max, t, progress in
        down.get() ? false : download(url, path, max, t, progress)
      }
    })
    u.tick()
    #expect(u.status == .idle && r.posts.get().isEmpty)
    down.set(false)
    r.clock.edit { $0 += AutoUpdater.retryDelay }
    u.tick()
    #expect(u.status == .ready(version: "1.5.0"))
  }
}
