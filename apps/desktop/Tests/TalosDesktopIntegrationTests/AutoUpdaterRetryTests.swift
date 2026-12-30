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
    let r = try Rig(); try r.publish()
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

  @Test func aFolderThatTakesNoFileIsNamedAndSaidOnce() throws {
    let r = try Rig(); try r.publish(); let u = r.updater()
    try FileManager.default.createDirectory(atPath: u.dir, withIntermediateDirectories: true)
    chmod(u.dir, 0o500); defer { chmod(u.dir, 0o700) }
    for _ in 0..<2 { u.tick(); r.clock.edit { $0 += AutoUpdate.checkEvery + 1 } }
    guard case .failed(let line, _, _) = u.status else { Issue.record("still says \(u.status)"); return }
    #expect(line.contains("isn\u{2019}t allowed to change its own folder") && r.posts.get() == [line])
    chmod(u.dir, 0o700); u.tick()
    #expect(u.status == .ready(version: "1.5.0"), "the next check goes on by itself")
  }
}
