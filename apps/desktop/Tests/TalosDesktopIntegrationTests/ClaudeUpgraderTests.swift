import Foundation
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

  @Test func anUpdateThatLeavesItOldFallsBackToo() {
    let w = World(version: "2.1.246")
    w.onInstall = { w in w.version = "2.1.328" }
    #expect(upgrader(w).ensure(minimum: "2.1.304", say: said(w)) == nil)
    #expect(w.ran.count == 1 && w.installs == 1)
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
}

@Suite("Claude upgrader: the binary Main launches")
struct ClaudeUpgraderBinaryTests {
  func exe(_ dirs: [String: String]) -> String {
    let root = NSTemporaryDirectory() + "talos-bin-" + UUID().uuidString
    for (d, body) in dirs {
      try? FileManager.default.createDirectory(atPath: root + d, withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: root + d + "/claude", contents: Data(body.utf8), attributes: [.posixPermissions: 0o755])
    }
    return root
  }

  @Test func theFirstClaudeOnThePathIsTheOneChecked() throws {
    let root = exe(["/h/.local/bin": "#!/bin/sh\necho '2.1.328 (Claude Code)'\n", "/opt/bin": "#!/bin/sh\necho '2.1.246 (Claude Code)'\n"])
    defer { try? FileManager.default.removeItem(atPath: root) }
    // ~/.local/bin first, as the app's PATH has it: the new one is what Main starts, so nothing is updated
    let env = ["PATH": "\(root)/h/.local/bin:\(root)/opt/bin:/usr/bin"]
    let u = ClaudeUpgrader(env: env.merging(["HOME": root + "/h"]) { a, _ in a }, claudePath: "auto", home: root + "/h", installer: nil)
    #expect(u.findClaude() == root + "/h/.local/bin/claude")
    #expect(u.ensure(minimum: "2.1.304", say: { _ in }) == nil)
    // the old one listed first on an old PATH: ~/.local/bin still wins, for claude only: it is the binary Main starts
    let old = ClaudeUpgrader(env: ["PATH": "\(root)/opt/bin:\(root)/h/.local/bin", "HOME": root + "/h"], claudePath: "auto", home: root + "/h", installer: nil)
    #expect(old.findClaude() == root + "/h/.local/bin/claude")
    #expect(old.versionOf(root + "/opt/bin/claude") == "2.1.246")
  }
}
