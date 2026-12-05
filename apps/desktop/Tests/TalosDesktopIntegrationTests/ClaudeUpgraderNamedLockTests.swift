import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// A program the owner named is checked and never installed over; two update runs at once run the updater once.
@Suite("Claude upgrader: a named program, and one update at a time")
struct ClaudeUpgraderNamedLockTests {
  final class World: @unchecked Sendable {
    let lock = NSLock()
    var version: String?
    var found = true
    var updates = 0
    var installs = 0
    var said: [String] = []
    var updateTakes: UInt32 = 0
    init(version: String?) { self.version = version }
  }

  func upgrader(_ w: World, claudePath: String, lockPath: String? = nil) -> ClaudeUpgrader {
    var u = ClaudeUpgrader(env: ["HOME": "/h"], claudePath: claudePath, home: "/h", installer: nil, lockPath: lockPath)
    u.findClaude = { w.lock.withLock { w.found ? "/opt/chosen/claude" : nil } }
    u.versionOf = { _ in w.lock.withLock { w.version } }
    u.run = { _, _ in
      w.lock.withLock { w.updates += 1 }
      usleep(w.updateTakes)
      w.lock.withLock { w.version = "2.1.328" }
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    u.install = {
      w.lock.withLock { w.installs += 1; w.version = "2.1.328"; w.found = true }
      return nil
    }
    return u
  }
  func said(_ w: World) -> @Sendable (String) -> Void { { s in w.lock.withLock { w.said.append(s) } } }

  @Test func aNamedOldProgramIsNeverUpdatedOrInstalledOverAndRetryDownloadsNothing() throws {
    let w = World(version: "2.1.246")
    let u = upgrader(w, claudePath: "/opt/chosen/claude")
    for _ in 0..<3 {  // the first press and two Retries
      let why = try #require(u.ensure(minimum: "2.1.304", say: said(w)))
      #expect(why == ClaudeCodeUpgrade.namedTooOld("/opt/chosen/claude", version: "2.1.246", minimum: "2.1.304"), "\(why)")
      #expect(why.contains("/opt/chosen/claude") && why.contains("Retry") && why.contains("automatic"), "\(why)")
      #expect(OnboardingCopy.forbiddenWords(in: why).isEmpty, "\(OnboardingCopy.forbiddenWords(in: why))")
    }
    #expect(w.updates == 0 && w.installs == 0, "updates \(w.updates), installs \(w.installs)")
    #expect(w.said.isEmpty, "no 'Updating' or 'Installing' line for a program that is left alone: \(w.said)")
  }

  @Test func aNamedProgramThatIsMissingIsSaidAndNothingIsInstalled() throws {
    let w = World(version: nil)
    w.found = false
    let why = try #require(upgrader(w, claudePath: "/opt/chosen/claude").ensure(minimum: "2.1.304", say: said(w)))
    #expect(why == ClaudeCodeUpgrade.namedMissing("/opt/chosen/claude"))
    #expect(w.installs == 0 && w.updates == 0)
  }

  @Test func aNamedProgramThatIsNewEnoughPassesAndAfterTheOwnerUpdatesItRetryPasses() {
    let w = World(version: "2.1.246")
    let u = upgrader(w, claudePath: "/opt/chosen/claude")
    #expect(u.ensure(minimum: "2.1.304", say: said(w)) != nil)
    w.lock.withLock { w.version = "2.1.330" }  // the owner updated it
    #expect(u.ensure(minimum: "2.1.304", say: said(w)) == nil)
    #expect(w.installs == 0 && w.updates == 0)
  }

  @Test func autoAndTheSpellingsTheInstallerReachesAreLookedAfterAsBefore() {
    for p in ["auto", "claude", "/h/.local/bin/claude", "~/.local/bin/claude"] {
      let w = World(version: "2.1.246")
      #expect(upgrader(w, claudePath: p).ensure(minimum: "2.1.304", say: said(w)) == nil, "\(p)")
      #expect(w.updates == 1, "\(p) is updated")
    }
  }

  @Test func twoRunsAtOnceRunTheUpdaterOnce() async throws {
    let dir = TestTempDir.make("talos-bin-")
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let w = World(version: "2.1.246")
    w.updateTakes = 700_000
    let lockPath = dir + "/claude-update.lock"
    async let a = Task.detached { self.upgrader(w, claudePath: "auto", lockPath: lockPath).ensure(minimum: "2.1.304", say: self.said(w)) }.value
    usleep(150_000)  // the first one is inside its update
    async let b = Task.detached { self.upgrader(w, claudePath: "auto", lockPath: lockPath).ensure(minimum: "2.1.304", say: self.said(w)) }.value
    let (ra, rb) = await (a, b)
    #expect(ra == nil && rb == nil)
    #expect(w.updates == 1 && w.installs == 0, "updates \(w.updates), installs \(w.installs)")
    #expect(w.said.contains(ClaudeCodeUpgrade.waiting), "the second window says it waits: \(w.said)")
  }

  @Test func aSecondCallerThatWaitsTooLongSaysSoAndChangesNothing() throws {
    let dir = TestTempDir.make("talos-bin-")
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let lockPath = dir + "/claude-update.lock"
    let held = open(lockPath, O_RDWR | O_CREAT, 0o600)
    #expect(flock(held, LOCK_EX | LOCK_NB) == 0)
    defer { flock(held, LOCK_UN); close(held) }
    let w = World(version: "2.1.246")
    var u = upgrader(w, claudePath: "auto", lockPath: lockPath)
    u.lockWait = 0.5
    #expect(u.ensure(minimum: "2.1.304", say: said(w)) == ClaudeCodeUpgrade.busy)
    #expect(w.updates == 0 && w.installs == 0)
  }

  /// R1-2: only "another run holds it" is waited for. A file system that cannot lock (ENOTSUP, ENOLCK) does not spin until the wait ends.
  @Test func aLockThatCannotBeTakenIsNotWaitedForAndTheCheckGoesOn() throws {
    for err in [ENOTSUP, ENOLCK] {
      let dir = TestTempDir.make("talos-bin-")
      defer { try? FileManager.default.removeItem(atPath: dir) }
      let w = World(version: "2.1.246")
      var u = upgrader(w, claudePath: "auto", lockPath: dir + "/claude-update.lock")
      u.lockWait = 3
      u.tryFlock = { _, _ in err }
      let t0 = Date()
      #expect(u.ensure(minimum: "2.1.304", say: said(w)) == nil)
      #expect(Date().timeIntervalSince(t0) < 1.5, "errno \(err) was waited for")
      #expect(w.updates == 1)
      #expect(!w.said.contains(ClaudeCodeUpgrade.waiting))
    }
  }
}

private enum TestTempDir {
  static func make(_ prefix: String) -> String {
    let d = NSTemporaryDirectory() + prefix + UUID().uuidString
    try? FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return d
  }
}
