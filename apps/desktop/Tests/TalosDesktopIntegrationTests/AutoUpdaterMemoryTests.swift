import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// #2115: before an update installs on a Mac short of memory, Talos frees what it holds, waits, and puts the update off; held for a day it
/// goes in at night. The memory reading, the clock and the three ways of freeing are the test's own: nothing on this Mac is read, closed or
/// signalled.
@Suite("Update: free memory before installing", .serialized)
struct AutoUpdaterMemoryTests {
  typealias Rig = AutoUpdaterTests.Rig

  final class Mac: @unchecked Sendable {
    let free = AutoUpdaterTests.Box<Int?>(5)
    /// What was asked of this Mac, in order: "read" for a memory reading, then the steps.
    let calls = AutoUpdaterTests.Box<[String]>([])
    var steps: [String] { calls.get().filter { $0 != "read" } }
    var hook: @Sendable (inout AutoUpdater.Hooks) -> Void {
      { [free, calls] h in
        h.freeMemory = {
          calls.edit { $0.append("read") }
          return free.get()
        }
        h.parkIdleThreads = { calls.edit { $0.append("park") } }
        h.restBrowser = { calls.edit { $0.append("browser") } }
        h.wakeBrowser = { calls.edit { $0.append("browser back") } }
        h.stopStrayBuilds = { _ in calls.edit { $0.append("builds") } }
      }
    }
  }

  static func ready(_ r: Rig, _ mac: Mac) throws -> AutoUpdater {
    try r.publish()
    let u = r.updater(hooks: mac.hook)
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    return u
  }

  static func steps(_ r: Rig, _ u: AutoUpdater, _ n: Int) {
    for _ in 0..<n {
      r.wallShift.edit { $0 += 30 }
      AutoUpdaterCheckNowTests.step(r, u)
    }
  }

  static func count(_ r: Rig, _ line: String) -> Int { r.posts.get().filter { $0 == line }.count }
  static func held(_ r: Rig) -> Data? { FileManager.default.contents(atPath: r.home + "/auto-update/memory-held.json") }

  @Test(arguments: [UpdateMemory.floor, nil]) func enoughMemoryOrAReadingThatFailsStopsNothing(free: Int?) throws {
    let r = try Rig(), mac = Mac()
    mac.free.set(free)
    Self.steps(r, try Self.ready(r, mac), 20)
    #expect(!r.spawns.get().isEmpty && mac.steps == [], "\(r.audit())")
  }

  /// One good reading announces the update and does not start the hold over: only the install does.
  @Test func belowTheFloorItFreesInOrderAndTheHoldEndsOnlyWithTheInstall() throws {
    let r = try Rig(), mac = Mac()
    let u = try Self.ready(r, mac)
    Self.steps(r, u, 4)
    let calls = mac.calls.get()
    #expect(mac.steps == ["park", "browser", "builds"], "\(calls)")
    for (a, b) in [("park", "browser"), ("browser", "builds")] {
      #expect(calls[calls.firstIndex(of: a)!..<calls.firstIndex(of: b)!].contains("read"), "read again between \(a) and \(b): \(calls)")
    }
    #expect(u.status == .postponed(version: "1.5.0", why: UpdateMemory.waitingWhy))
    #expect(Self.count(r, AutoUpdate.noticeLine("1.5.0")) == 0, "not announced while it waits")
    let first = try #require(Self.held(r))
    mac.free.set(60)
    for _ in 0..<6 where Self.count(r, AutoUpdate.noticeLine("1.5.0")) == 0 { Self.steps(r, u, 1) }
    mac.free.set(5)
    Self.steps(r, u, 6)
    #expect(r.spawns.get().isEmpty && r.head() == r.a && Self.held(r) == first, "\(r.audit())")
    mac.free.set(60)
    Self.steps(r, u, 20)
    #expect(!r.spawns.get().isEmpty && Self.held(r) == nil, "\(u.status)\n\(r.audit())")
    #expect(Self.count(r, UpdateMemory.waitingLine("1.5.0")) == 1 && Self.count(r, UpdateMemory.goesOnLine("1.5.0")) == 1)
  }

  @Test func stillShortAfterTenMinutesItIsPutOffAndTriedAgain() throws {
    let r = try Rig(), mac = Mac()
    let u = try Self.ready(r, mac)
    Self.steps(r, u, 40)  // 20 minutes
    #expect(u.status == .postponed(version: "1.5.0", why: UpdateMemory.laterWhy), "\(u.status)\n\(r.audit())")
    #expect(mac.steps == ["park", "browser", "builds", "browser back"], "no second round before the retry")
    Self.steps(r, u, 80)  // past the retry
    #expect(mac.steps.count >= 6 && r.spawns.get().isEmpty, "\(mac.steps)")
    #expect(Self.count(r, UpdateMemory.waitingLine("1.5.0")) == 1)
  }

  /// An agent at work, in a terminal or on the SDK where only the helper knows: its browser stays open, and no line promises an install.
  @Test(arguments: [false, true]) func anAgentAtWorkKeepsTheBrowserAndNoInstallIsPromised(onSdk: Bool) throws {
    let r = try Rig(), mac = Mac()
    if !onSdk { r.busy.set(["main running"]) }
    try r.publish()
    let u = r.updater(hooks: { h in
      mac.hook(&h)
      h.helperBusy = { onSdk }
    })
    u.tick()
    Self.steps(r, u, 6)
    #expect(mac.steps == ["park", "builds"], "\(r.audit())")
    #expect(Self.count(r, AutoUpdate.graceLine("1.5.0")) == 0)
  }

  /// Held a day it goes in at night while no agent works, also when 5:00 passes after it was announced; held two days, at any hour.
  @Test(arguments: [(1, 12, 0, false, false), (1, 4, 57, false, true), (1, 4, 50, true, false), (2, 12, 0, false, true)])
  func heldLongItInstallsAnyway(_ row: (days: Int, hour: Int, minute: Int, busy: Bool, installs: Bool)) throws {
    let r = try Rig(), mac = Mac()
    Self.steps(r, try Self.ready(r, mac), 30)
    #expect(r.spawns.get().isEmpty)
    var record = try #require((try? JSONSerialization.jsonObject(with: Self.held(r) ?? Data())) as? [String: Any])
    let then = try #require(
      Calendar.current.nextDate(after: Date(), matching: DateComponents(hour: row.hour, minute: row.minute), matchingPolicy: .nextTime))
    record["since"] = then.timeIntervalSince1970 - Double(row.days) * UpdateMemory.holdLimit - 3600
    try JSONSerialization.data(withJSONObject: record).write(to: URL(fileURLWithPath: r.home + "/auto-update/memory-held.json"))
    r.wallShift.set(then.timeIntervalSinceNow)
    if row.busy { r.busy.set(["main running"]) }
    let again = r.updater(hooks: mac.hook)  // the app started again
    Self.steps(r, again, 15)
    #expect(r.spawns.get().isEmpty != row.installs, "\(again.status)\n\(r.audit())")
    #expect(Self.count(r, UpdateMemory.anywayLine) == (row.installs ? 1 : 0), "\(r.posts.get())")
  }

  @Test func updateNowAndFinishUpdateFreeWhatTheyCanAndDoNotWait() throws {
    let all = ["park", "browser", "builds"]
    let r = try Rig(), mac = Mac()
    let u = try Self.ready(r, mac)
    Self.steps(r, u, 4)
    #expect(r.spawns.get().isEmpty && mac.steps == all)
    u.updateNow()
    Self.steps(r, u, 4)
    #expect(!r.spawns.get().isEmpty && mac.steps == all + all, "\(u.status)\n\(r.audit())")
    #expect(Self.count(r, UpdateMemory.anywayLine) == 0, "the owner asked: nothing to explain")

    let r2 = try Rig(), mac2 = Mac()
    let late = AutoUpdaterCatchupTests.launch(r2, commit: r2.b, hooks: mac2.hook)
    AutoUpdaterCatchupTests.drive(r2, late, max: 6)
    #expect(r2.head() == r2.a && mac2.steps == all, "the catch-up waits for memory by itself: \(r2.audit())")
    late.finishCatchup()
    AutoUpdaterCatchupTests.drive(r2, late, max: 4)
    #expect(r2.head() == r2.b && mac2.steps == all + all, "\(r2.audit())")
  }
}
