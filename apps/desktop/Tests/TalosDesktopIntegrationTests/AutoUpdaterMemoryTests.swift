import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

@Suite("Update: free memory before installing", .serialized)
struct AutoUpdaterMemoryTests {
  typealias Rig = AutoUpdaterTests.Rig

  static func steps(_ r: Rig, _ u: AutoUpdater, _ n: Int) {
    for _ in 0..<n {
      r.wallShift.edit { $0 += 30 }
      AutoUpdaterCheckNowTests.step(r, u)
    }
  }

  @Test func lowMemoryPostponesTheSwap() throws {
    let r = try Rig()
    try r.publish()
    let u = r.updater(hooks: { $0.freeMemory = { 5 } })
    u.tick()
    Self.steps(r, u, 40)
    #expect(u.status == .postponed(version: "1.5.0", why: UpdateMemory.laterWhy))
    #expect(r.spawns.get().isEmpty)
  }

  /// An agent at work, in a terminal or on the SDK where only the helper knows: its browser stays open, and no line promises an install.
  @Test(arguments: [false, true]) func anAgentAtWorkKeepsTheBrowserAndNoInstallIsPromised(onSdk: Bool) throws {
    let r = try Rig()
    let rested = AutoUpdaterTests.Box(false)
    if !onSdk { r.busy.set(["main running"]) }
    try r.publish()
    let u = r.updater(hooks: { h in
      h.freeMemory = { 5 }
      h.restBrowser = { rested.set(true) }
      h.helperBusy = { onSdk }
    })
    u.tick()
    Self.steps(r, u, 6)
    #expect(!rested.get())
    #expect(!r.posts.get().contains(AutoUpdate.graceLine("1.5.0")))
  }
}
