import Foundation
import TalosTestSupport
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// The order of the steps, with fakes for the programs: update first, then the installer, the version read again each time.
@Suite("Claude upgrader")
struct ClaudeUpgraderTests {
  final class World: @unchecked Sendable {
    let lock = NSLock()
    var version: String?  // what `claude --version` says now; nil = no claude
    var ran: [[String]] = []
    var onUpdate: ((World) -> RunResult)?
    var installResult: String?
    var onInstall: ((World) -> Void)?
    var installs = 0
    var said: [String] = []
    init(version: String?) { self.version = version }
  }

  func upgrader(_ w: World) -> ClaudeUpgrader {
    var u = ClaudeUpgrader(env: [:], claudePath: "auto", home: "/h", installer: nil)
    u.findClaude = { w.lock.withLock { w.version == nil ? nil : "/old/bin/claude" } }
    u.versionOf = { _ in w.lock.withLock { w.version } }
    u.run = { argv, _ in
      w.lock.withLock { w.ran.append(argv) }
      return w.onUpdate?(w) ?? RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    u.install = {
      w.lock.withLock { w.installs += 1 }
      w.onInstall?(w)
      return w.installResult
    }
    return u
  }
  func said(_ w: World) -> @Sendable (String) -> Void { { s in w.lock.withLock { w.said.append(s) } } }
  func fail() -> RunResult { RunResult(status: 1, stdout: Data(), stderr: Data("boom".utf8), timedOut: false) }

  @Test func aNewEnoughClaudeIsLeftAlone() {
    let w = World(version: "2.1.312")
    #expect(upgrader(w).ensure(minimum: "2.1.304", say: said(w)) == nil)
    #expect(w.ran.isEmpty && w.installs == 0 && w.said.isEmpty)
  }

  @Test func anOldClaudeRunsItsOwnUpdateThenReadsTheVersionAgain() {
    let w = World(version: "2.1.246")
    w.onUpdate = { w in w.version = "2.1.320"; return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false) }
    #expect(upgrader(w).ensure(minimum: "2.1.304", say: said(w)) == nil)
    #expect(w.ran == [["/old/bin/claude", "update"]])
    #expect(w.installs == 0, "the update was enough")
    #expect(w.said.count == 1 && w.said[0].contains("2.1.246") && w.said[0].contains("2.1.304"))
  }

  @Test func aFailedUpdateFallsBackToTheInstaller() {
    let w = World(version: "2.1.246")
    w.onUpdate = { _ in self.fail() }
    w.onInstall = { w in w.version = "2.1.328" }
    #expect(upgrader(w).ensure(minimum: "2.1.304", say: said(w)) == nil)
    #expect(w.installs == 1)
  }

  @Test func aMissingClaudeGoesStraightToTheInstaller() {
    let w = World(version: nil)
    w.onInstall = { w in w.version = "2.1.328" }
    #expect(upgrader(w).ensure(minimum: "2.1.304", say: said(w)) == nil)
    #expect(w.ran.isEmpty && w.installs == 1)
  }

  @Test func bothFailingIsAPlainMessageWithTryAgainAndNoCommand() throws {
    let w = World(version: "2.1.246")
    w.onUpdate = { _ in self.fail() }
    w.installResult = ClaudeCodeUpgrade.failed
    let why = try #require(upgrader(w).ensure(minimum: "2.1.304", say: said(w)))
    #expect(why.contains("Retry") && !why.contains("Try again") && why.contains("Report a bug"), "\(why)")
    #expect(!why.contains("claude update") && !why.contains("curl") && !why.contains("claude.ai") && !why.contains("boom"), "never raw output: \(why)")
    #expect(OnboardingCopy.forbiddenWords(in: why).isEmpty, "\(OnboardingCopy.forbiddenWords(in: why))")
    #expect(!why.hasPrefix("Install Claude Code from"), "the manual step is the last line, never the first answer")
  }

  @Test func aMinimumThatCannotBeReadIsAFailureNotASkip() {
    let w = World(version: "2.1.246")
    #expect(upgrader(w).ensure(minimum: nil, say: said(w)) == ClaudeCodeUpgrade.minimumUnreadable)
    let ok = World(version: "2.1.999")
    #expect(upgrader(ok).ensure(minimum: nil, say: said(ok)) == ClaudeCodeUpgrade.minimumUnreadable, "even a new claude: nothing is judged against an unknown number")
    #expect(w.ran.isEmpty && w.installs == 0)
  }

  @Test func theTimeLimitEndsTheWholeGroup() throws {
    // a shell that starts a sleeping child and waits: the limit must end the child too
    let marker = NSTemporaryDirectory() + "talos-group-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: marker) }
    let r = ProcessRunner.run(["/bin/sh", "-c", "sleep 30 & echo $! > \(marker); wait"], timeout: 1, killGroup: true)
    #expect(r.timedOut)
    let pid = Int32(try String(contentsOfFile: marker, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
    #expect(pid > 0)
    usleep(300_000)
    #expect(kill(pid, 0) != 0, "the grandchild is gone")
  }

  /// After a crash and at a quit: what setup started ends, by pid and start time; a process that only has such a pid is left alone.
  @Test func whatSetupStartedEndsWithTalosAndNothingElseDoes() throws {
    let dir = NSTemporaryDirectory() + "talos-children-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    func sleeper(_ all: SetupChildren) throws -> Int32 {
      Thread.detachNewThread { _ = all.run(["/bin/sh", "-c", "sleep 30 & wait"], env: [:], timeout: 20 * waitScale) }
      for _ in 0..<Int(400 * waitScale) {
        if let n = try FileManager.default.contentsOfDirectory(atPath: dir).first(where: { $0.hasPrefix(SetupChildren.prefix) }) { return Int32(n.dropFirst(SetupChildren.prefix.count)) ?? 0 }
        usleep(5_000)
      }
      return 0
    }
    let first = SetupChildren(folder: dir)
    let pid = try sleeper(first)
    let start = try #require(CutTurnProcs.start(pid))
    let note = dir + "/" + SetupChildren.prefix + "\(pid)"
    for (wrong, ends) in [(Int64(1), false), (0, true)] {
      try "\(pid) \(start + wrong) 1 1".write(toFile: note, atomically: true, encoding: .utf8)  // of a Talos that is gone
      SetupChildren(folder: dir).endLeftovers()
      #expect(ProcessInspect.groupAlive(pid) != ends && !FileManager.default.fileExists(atPath: note))
    }
    let last = try sleeper(first)
    first.endAll()
    #expect(last > 0 && !ProcessInspect.groupAlive(last) && first.run(["/usr/bin/true"], env: [:], timeout: 5 * waitScale).status == 127)
  }
}
