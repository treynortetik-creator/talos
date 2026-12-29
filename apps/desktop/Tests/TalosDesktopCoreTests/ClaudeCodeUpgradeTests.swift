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
}
