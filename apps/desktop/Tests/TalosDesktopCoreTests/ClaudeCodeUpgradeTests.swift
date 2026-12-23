import Foundation
import Testing
@testable import TalosDesktopCore

/// Claude Code too old or missing: what the app decides, where the minimum comes from, and the PATH order that makes the new one win.
@Suite("Claude Code upgrade")
struct ClaudeCodeUpgradeTests {

  @Test func theDecision() {
    #expect(ClaudeCodeUpgrade.plan(found: false, version: nil, minimum: "2.1.304") == .install)
    #expect(ClaudeCodeUpgrade.plan(found: true, version: "2.1.246", minimum: "2.1.304") == .update)
    #expect(ClaudeCodeUpgrade.plan(found: true, version: nil, minimum: "2.1.304") == .update, "a version that cannot be read is treated as old")
    #expect(ClaudeCodeUpgrade.plan(found: true, version: "2.1.312", minimum: "2.1.304") == .nothing)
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

}
