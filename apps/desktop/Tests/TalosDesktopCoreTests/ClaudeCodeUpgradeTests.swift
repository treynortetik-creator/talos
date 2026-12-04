import Foundation
import Testing
@testable import TalosDesktopCore

/// Claude Code too old or missing: what the app decides, where the minimum comes from, and the PATH order that makes the new one win.
@Suite("Claude Code upgrade")
struct ClaudeCodeUpgradeTests {
  @Test func versionsCompareNumberByNumber() {
    #expect(ClaudeCodeUpgrade.isOlder("2.1.246", than: "2.1.304") == true)
    #expect(ClaudeCodeUpgrade.isOlder("2.1.304", than: "2.1.304") == false)
    #expect(ClaudeCodeUpgrade.isOlder("2.1.1000", than: "2.1.304") == false)
    #expect(ClaudeCodeUpgrade.isOlder("2.2", than: "2.1.304") == false)
    #expect(ClaudeCodeUpgrade.isOlder("1.9.999", than: "2.0.0") == true)
    #expect(ClaudeCodeUpgrade.isOlder("two", than: "2.1.304") == nil)
  }

  @Test func theDecision() {
    #expect(ClaudeCodeUpgrade.plan(found: false, version: nil, minimum: "2.1.304") == .install)
    #expect(ClaudeCodeUpgrade.plan(found: true, version: "2.1.246", minimum: "2.1.304") == .update)
    #expect(ClaudeCodeUpgrade.plan(found: true, version: nil, minimum: "2.1.304") == .update, "a version that cannot be read is treated as old")
    #expect(ClaudeCodeUpgrade.plan(found: true, version: "2.1.312", minimum: "2.1.304") == .nothing)
  }

  @Test func theMinimumIsTheProtocolConstant() throws {
    let session = "import x\nexport const CLAUDE_CODE_MIN_VERSION = '2.1.304'\n/** doc */\n"
    #expect(ClaudeCodeUpgrade.minimum(fromSessionSource: session) == "2.1.304")
    #expect(ClaudeCodeUpgrade.minimum(fromSessionSource: "nothing here") == nil)
    let root = NSTemporaryDirectory() + "talos-req-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: root) }
    try FileManager.default.createDirectory(atPath: root + "/packages/protocol/src", withIntermediateDirectories: true)
    try session.write(toFile: root + "/packages/protocol/src/session.ts", atomically: true, encoding: .utf8)
    #expect(ClaudeCodeUpgrade.minimum(cloneRoot: root) == "2.1.304")
    #expect(ClaudeCodeUpgrade.minimum(cloneRoot: root + "/missing") == nil)
  }

  @Test func theRealProtocolFloorIsReadFromThisRepository() throws {
    // the clone this test runs in: the same file install.sh reads
    let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().path
    let min = try #require(ClaudeCodeUpgrade.minimum(cloneRoot: repo))
    #expect(min.split(separator: ".").count == 3)
  }

  // MARK: which claude (the one lookup, Main's)

  func isExec(_ set: Set<String>) -> (String) -> Bool { { set.contains($0) } }

  @Test func onlyClaudeIsLookedUpWithLocalBinFirst() {
    let have: Set<String> = ["/h/.local/bin/claude", "/opt/homebrew/bin/claude", "/opt/homebrew/bin/python3", "/h/.local/bin/python3"]
    let env = ["PATH": "/opt/homebrew/bin:/usr/bin", "HOME": "/h"]
    #expect(MainClaude.find(claudePath: "auto", home: "/x", env: env, isExecutable: isExec(have)) == "/h/.local/bin/claude")
    // no other program is affected: python3 still comes from the PATH's own order
    #expect(LoginShellEnv.which("python3", path: env["PATH"], isExecutable: isExec(have)) == "/opt/homebrew/bin/python3")
    // nothing in ~/.local/bin: the PATH decides
    #expect(MainClaude.find(claudePath: "auto", home: "/x", env: env, isExecutable: isExec(["/opt/homebrew/bin/claude"])) == "/opt/homebrew/bin/claude")
    #expect(MainClaude.find(claudePath: "auto", home: "/x", env: env, isExecutable: isExec([])) == nil)
  }

  @Test func theHomeIsTheEnvironmentsNotTheProcess() {
    let have: Set<String> = ["/env-home/.local/bin/claude", "/fallback/.local/bin/claude"]
    #expect(MainClaude.find(claudePath: "auto", home: "/fallback", env: ["PATH": "/usr/bin", "HOME": "/env-home"], isExecutable: isExec(have)) == "/env-home/.local/bin/claude")
    #expect(MainClaude.find(claudePath: "auto", home: "/fallback", env: ["PATH": "/usr/bin"], isExecutable: isExec(have)) == "/fallback/.local/bin/claude")
  }

  @Test func aConfiguredClaudePathIsHonoured() {
    let have: Set<String> = ["/h/.local/bin/claude", "/custom/claude", "/h/tools/claude"]
    let env = ["PATH": "/usr/bin", "HOME": "/h"]
    #expect(MainClaude.find(claudePath: "/custom/claude", home: "/h", env: env, isExecutable: isExec(have)) == "/custom/claude", "an explicit path is never replaced")
    #expect(MainClaude.find(claudePath: "~/tools/claude", home: "/h", env: env, isExecutable: isExec(have)) == "/h/tools/claude")
    #expect(MainClaude.find(claudePath: "/missing/claude", home: "/h", env: env, isExecutable: isExec(have)) == nil)
  }

  @Test func failureWordsAreOnePlainSentenceWithNoTerminalPageAndOneButton() {
    for t in [ClaudeCodeUpgrade.failed, ClaudeCodeUpgrade.minimumUnreadable, ClaudeCodeUpgrade.stillOld("2.1.246", minimum: "2.1.304")] {
      #expect(t.contains("Retry") && !t.contains("Try again"), "the step's button is Retry: \(t)")
      #expect(t.contains("Report a bug") && !t.contains("claude.ai") && !t.contains("http"), "\(t)")
      #expect(OnboardingCopy.forbiddenWords(in: t).isEmpty && MacWords.forbiddenWords(in: t).isEmpty, "\(t)")
    }
  }
}
