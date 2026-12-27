import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The timer's own check gets one quiet retry when the network is down, and a wake brings the next check forward. Fakes only (the rig's feed).
@Suite("Update: one quiet retry, and a check after waking")
struct AutoUpdaterRetryTests {
  typealias Rig = AutoUpdaterTests.Rig
  typealias Box = AutoUpdaterTests.Box

  /// An updater whose feed answers only while `up`, and every status it showed.
  static func rig(_ r: Rig, up: Box<Bool>, seen: Box<[UpdateStatus]>) -> AutoUpdater {
    r.updater(hooks: { h in
      let fetch = h.fetch
      h.fetch = { url, max, t in up.get() ? fetch(url, max, t) : nil }
      h.onStatus = { s in seen.edit { $0.append(s) } }
    })
  }

  static func checks(_ r: Rig) -> Int { r.audit().components(separatedBy: "auto_update check\n").count - 1 }

  static func showedFailure(_ seen: Box<[UpdateStatus]>) -> Bool {
    seen.get().contains { if case .failed = $0 { return true } else { return false } }
  }

  @Test func aFailedCheckIsMadeAgainAfterTwoMinutesAndNoFailureIsShown() throws {
    let r = try Rig()
    try r.publish(version: "1.4.0")
    let up = Box(false), seen = Box<[UpdateStatus]>([])
    let u = Self.rig(r, up: up, seen: seen)
    u.tick()
    #expect(Self.checks(r) == 1 && seen.get().isEmpty, "nothing is said: \(seen.get())")
    up.set(true)
    r.clock.edit { $0 += 119 }
    u.tick()
    #expect(Self.checks(r) == 1, "not before two minutes")
    r.clock.edit { $0 += 1 }
    u.tick()
    #expect(Self.checks(r) == 2 && u.status == .upToDate(version: "1.4.0"))
    #expect(!Self.showedFailure(seen))
  }

  @Test func twoFailuresInARowAreSaidAndTheNextCheckIsAnHourOn() throws {
    let r = try Rig()
    let up = Box(false), seen = Box<[UpdateStatus]>([])
    let u = Self.rig(r, up: up, seen: seen)
    u.tick()
    r.clock.edit { $0 += 120 }
    u.tick()
    #expect(Self.checks(r) == 2 && u.status == .failed(line: AutoUpdate.unreachableLine, logPath: u.logPathForOwner))
    r.clock.edit { $0 += AutoUpdate.checkEvery - 1 }
    u.tick()
    #expect(Self.checks(r) == 2, "one retry, then the usual hour")
    r.clock.edit { $0 += 1 }
    u.tick()
    #expect(Self.checks(r) == 3)
    r.clock.edit { $0 += 120 }
    u.tick()
    #expect(Self.checks(r) == 4, "the next hour's check has a retry of its own")
  }

  @Test func aDownloadThatFailsIsTriedAgainOnceBeforeItIsSaid() throws {
    let r = try Rig()
    try r.publish()
    let seen = Box<[UpdateStatus]>([])
    let u = r.updater(hooks: { h in
      h.download = { _, _, _, _, _ in false }
      h.onStatus = { s in seen.edit { $0.append(s) } }
    })
    u.tick()
    #expect(u.status == .idle && !Self.showedFailure(seen), "no failure, and no spinner for a download that ended: \(u.status)")
    r.clock.edit { $0 += 120 }
    u.tick()
    #expect(u.status == .failed(line: AutoUpdate.downloadFailedLine, logPath: u.logPathForOwner))
  }

  /// The checkout again, without the release's commit: the check has to fetch it.
  static func withoutTheRelease(_ r: Rig) throws {
    try FileManager.default.removeItem(atPath: r.checkout)
    r.git(["clone", "-q", "--single-branch", "--branch", "main", TestTemp.fileURL(r.root + "/origin.git"), r.checkout])
    #expect(!ProcessRunner.run(["/usr/bin/git", "-C", r.checkout, "cat-file", "-e", r.b], env: r.env, timeout: 30 * waitScale).ok)
  }

  /// The four things a check takes from the network, in order.
  enum Step: CaseIterable { case manifest, signature, code, zip }

  /// An updater whose network is gone from `step` on, for as long as `down`.
  static func rig(_ r: Rig, losing step: Step, down: Box<Bool>, seen: Box<[UpdateStatus]>) -> AutoUpdater {
    r.updater(hooks: { h in
      let fetch = h.fetch, run = h.run, download = h.download
      h.fetch = { url, max, t in
        let lost = step == .manifest || (step == .signature && url.lastPathComponent == AutoUpdate.sigName)
        return down.get() && lost ? nil : fetch(url, max, t)
      }
      h.run = { argv, env, t in
        if down.get(), step == .code, argv.contains("fetch") { return RunResult(status: 128, stdout: Data(), stderr: Data(), timedOut: false) }
        return run(argv, env, t)
      }
      h.download = { url, path, max, t, progress in down.get() && step == .zip ? false : download(url, path, max, t, progress) }
      h.onStatus = { s in seen.edit { $0.append(s) } }
    })
  }

  @Test func aNetworkLostAtAnyStepIsTriedAgainAndTheUpdateThenGoesOn() throws {
    for step in Step.allCases {
      let r = try Rig()
      try r.publish()
      try Self.withoutTheRelease(r)
      let down = Box(true), seen = Box<[UpdateStatus]>([])
      let u = Self.rig(r, losing: step, down: down, seen: seen)
      u.tick()
      #expect(u.status == .idle && r.posts.get().isEmpty && !Self.showedFailure(seen), "\(step): nothing is said: \(seen.get())")
      down.set(false)
      r.clock.edit { $0 += AutoUpdater.retryDelay }
      u.tick()
      #expect(u.status == .ready(version: "1.5.0") && !Self.showedFailure(seen), "\(step): not held back for a day: \(u.status)")
    }
  }

  @Test func aNetworkLostAtAnyStepTwiceIsSaid() throws {
    for step in [Step.manifest, .code] {  // the two that count a second failure on their own
      let r = try Rig()
      try r.publish()
      try Self.withoutTheRelease(r)
      let seen = Box<[UpdateStatus]>([])
      let u = Self.rig(r, losing: step, down: Box(true), seen: seen)
      u.tick()
      r.clock.edit { $0 += AutoUpdater.retryDelay }
      u.tick()
      #expect(Self.checks(r) == 2 && Self.showedFailure(seen), "\(step): \(u.status)")
      if case .failed = u.status {} else { Issue.record("\(step): the failure stands: \(u.status)") }
    }
  }

  @Test func afterAWakeTheCheckComesOnceTheNetworkHasHadFifteenSeconds() throws {
    let r = try Rig()
    try r.publish(version: "1.4.0")
    let up = Box(true), seen = Box<[UpdateStatus]>([])
    let u = Self.rig(r, up: up, seen: seen)
    u.tick()
    #expect(Self.checks(r) == 1)
    r.clock.edit { $0 += 60 }  // the clock stops in sleep: the next check is still most of an hour away
    u.wake()
    r.clock.edit { $0 += 14 }
    u.tick()
    #expect(Self.checks(r) == 1, "not before 15 seconds")
    r.clock.edit { $0 += 1 }
    u.tick()
    #expect(Self.checks(r) == 2)
  }

  @Test func aWakeLeavesAnUpdateThatIsReadyAlone() throws {
    let r = try Rig()
    try r.publish()
    r.busy.set(["main running"])
    let up = Box(true), seen = Box<[UpdateStatus]>([])
    let u = Self.rig(r, up: up, seen: seen)
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    up.set(false)
    u.wake()
    r.clock.edit { $0 += 15 }
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0" && Self.checks(r) == 1, "the downloaded update is kept: \(u.status)")
  }

  // MARK: a check that shows nothing still counts as running

  /// The timer's check on another thread, held inside its first call of `hold` until `letGo` is signalled. Returns once it is in there.
  final class Held: @unchecked Sendable {
    let inside = DispatchSemaphore(value: 0), letGo = DispatchSemaphore(value: 0), ended = DispatchSemaphore(value: 0)
    private let once = Box(false)
    func hold() {
      if once.get() { return }
      once.set(true)
      inside.signal()
      _ = letGo.wait(timeout: .now() + 30 * waitScale)
    }
    func start(_ u: AutoUpdater) throws {
      Thread.detachNewThread {
        u.tick()
        self.ended.signal()
      }
      try #require(inside.wait(timeout: .now() + 20 * waitScale) == .success, "the check began")
    }
    func finish() throws {
      letGo.signal()
      try #require(ended.wait(timeout: .now() + 20 * waitScale) == .success, "the check ended")
    }
  }

  static func held(_ r: Rig, _ h: Held, up: Bool) -> AutoUpdater {
    r.updater(hooks: { k in
      let fetch = k.fetch
      k.fetch = { url, max, t in
        h.hold()
        return up ? fetch(url, max, t) : nil
      }
    })
  }

  /// The queue is held, so the owner's check is asked for and has not begun.
  @Test func aCheckTheOwnerAskedForIsNeverDroppedByAMoveOfTheHome() throws {
    for install in [false, true] {  // Check for Updates, then Install this update
      let r = try Rig()
      try r.publish(version: "1.4.0")
      let u = r.updater()
      let letGo = DispatchSemaphore(value: 0)
      u.queue.async { _ = letGo.wait(timeout: .now() + 20 * waitScale) }
      if install { u.installOnce() } else { u.checkNow() }
      #expect(!u.isChecking && !u.status.isBusy, "nothing shows it yet")
      #expect(!u.retireIfFree(), "install \(install): the ask would be lost")
      letGo.signal()
      u.queue.sync {}
      #expect(u.status == .upToDate(version: "1.4.0"), "install \(install): it was answered: \(u.status)")
      #expect(u.retireIfFree())
    }
  }

  @Test func aRetiredUpdaterStartsNoCheckWhoeverAsks() throws {
    for removing in [false, true] {  // another Talos home, then Remove Talos
      let r = try Rig()
      try r.publish(version: "1.4.0")
      let u = r.updater()
      if removing {
        u.phase = .applying(pid: 1)
        #expect(!u.holdForRemoval() && !u.isRetired, "a new version that is going in is not cut")
        u.phase = .idle(next: 0)
      }
      #expect(removing ? u.holdForRemoval() : u.retireIfFree())
      u.tick()
      u.checkNow()
      u.updateNow()
      u.queue.sync {}
      #expect(!u.isChecking && r.fetches.get() == 0 && Self.checks(r) == 0 && u.status == .idle, "removing \(removing)")
    }
  }
}
