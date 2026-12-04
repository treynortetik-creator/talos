import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The adopt dry run against the REAL CLI in this tree (apps/bridge, through bun), with the arguments the app builds and a scrubbed
/// environment: if the app and the installer's CLI ever disagree about `--exit-plan`, this fails the build.
@Suite("Adopt dry run, real CLI")
struct AdoptRealCliTests {
  static let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().path
  static let bun: String? = {
    let home = NSHomeDirectory()
    return [home + "/.bun/bin/bun", "/opt/homebrew/bin/bun", "/usr/local/bin/bun"].first { FileManager.default.isExecutableFile(atPath: $0) }
  }()

  private func run(_ args: [String], home: String) -> RunResult? {
    guard let bun = Self.bun else { return nil }
    var env = ["PATH": "/usr/bin:/bin:" + (bun as NSString).deletingLastPathComponent, "HOME": home, "TALOS_APP_HOME": home + "/talos-home"]
    env = ClaudeEnvScrub.scrub(env.merging(["CLAUDECODE": "1"]) { _, new in new })
    return ProcessRunner.run([bun, "--no-env-file", "run", Self.repo + "/apps/bridge/src/cli.ts"] + args, env: env, cwd: Self.repo, timeout: 120, killGroup: true)
  }

  @Test func aPlainFolderThatAdoptWouldChangeIsExitTenWithItsPlan() throws {
    // a Mac without bun or this tree's packages cannot run the real CLI: that is said, never a quiet pass
    guard Self.bun != nil else {
      Issue.record("bun is not installed (looked in ~/.bun/bin, /opt/homebrew/bin, /usr/local/bin): the real adopt CLI was not run")
      return
    }
    guard FileManager.default.fileExists(atPath: Self.repo + "/node_modules") else {
      Issue.record("\(Self.repo)/node_modules is missing (run pnpm install): the real adopt CLI was not run")
      return
    }
    let root = TestTemp.base + "talos-adopt-real-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: root) }
    let dir = root + "/plain-folder"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    FileManager.default.createFile(atPath: dir + "/CLAUDE.md", contents: Data("# mine\n".utf8))
    let r = try #require(run(AgentFolderSetup.adoptArguments(dir: dir, dryRun: true, repoint: false), home: root))
    #expect(r.status == 10, "exit \(r.status): \(r.out) \(r.err)")
    guard case .wouldChange(let plan) = AgentFolderSetup.adoptOutcome(status: r.status, output: r.out + r.err, dir: dir) else {
      Issue.record("not a plan: \(r.status)"); return
    }
    #expect(plan.contains("would write the talos-app server"))
    // the same dry run without the flag answers 0: the flag is what the app's card depends on
    let without = try #require(run(["adopt", "--agent-dir", dir, "--dry-run"], home: root))
    #expect(without.status == 0, "without --exit-plan: \(without.status)")
    // nothing was written
    #expect(!FileManager.default.fileExists(atPath: dir + "/.mcp.json"))
  }
}
