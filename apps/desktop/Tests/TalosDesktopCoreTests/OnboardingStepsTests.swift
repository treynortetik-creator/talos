import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Onboarding: tools, sign-in wording, owner rules")
struct OnboardingStepsTests {
  @Test func theOnlyCommandRunIsBrewInstallAsTheOwnerNeverRoot() {
    let f = PrereqPlan.Fix.brewInstall(label: "x", brew: "/opt/homebrew/bin/brew", formula: "tmux")
    #expect(PrereqPlan.argv(for: f, uid: 501) == .argv(["/opt/homebrew/bin/brew", "install", "tmux"]))
    #expect(PrereqPlan.argv(for: f, uid: 0) == .refused(OnboardingText.brewRefusedRoot))
    #expect(PrereqPlan.argv(for: .brewInstall(label: "x", brew: "brew", formula: "tmux"), uid: 501) == .refused(OnboardingText.brewFailed))
    #expect(PrereqPlan.argv(for: .brewInstall(label: "x", brew: "/b/brew", formula: "tmux; rm -rf ~"), uid: 501) == .refused(OnboardingText.brewFailed))
    #expect(PrereqPlan.argv(for: .openPage(label: "x", url: "https://bun.sh"), uid: 501) == .refused("not a command"))
  }

  private func folder() throws -> String {
    let d = TestTemp.base + "owner-rules-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return d
  }

  @Test func savedTextLandsInTheRulesFolderAndComesBack() throws {
    let d = try folder()
    defer { try? FileManager.default.removeItem(atPath: d) }
    let text = "Never include patient names or health details.\nAsk before you send anything."
    #expect(OwnerRules.save("  " + text + "  \n\n", agentDir: d) == .saved)
    #expect(OwnerRules.path(agentDir: d) == d + "/.claude/rules/owner-rules.md")
    let raw = try String(contentsOfFile: OwnerRules.path(agentDir: d), encoding: .utf8)
    #expect(raw.hasPrefix(OwnerRules.header) && raw.hasSuffix(text + "\n"))
    #expect(OwnerRules.load(agentDir: d) == text)
    #expect(!FileManager.default.fileExists(atPath: d + "/.claude/rules/talos-defaults.md"), "the shipped file is never touched")
  }

  @Test func aFileTalosDidNotWriteIsNeverReplacedOrRemoved() throws {
    let d = try folder()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try FileManager.default.createDirectory(atPath: d + "/.claude/rules", withIntermediateDirectories: true)
    let mine = "my own rules, written by hand\n"
    try mine.write(toFile: OwnerRules.path(agentDir: d), atomically: true, encoding: .utf8)
    guard case .refused = OwnerRules.save("new", agentDir: d) else { Issue.record("should refuse"); return }
    guard case .refused = OwnerRules.save("", agentDir: d) else { Issue.record("should refuse to remove"); return }
    #expect(try String(contentsOfFile: OwnerRules.path(agentDir: d), encoding: .utf8) == mine)
    #expect(OwnerRules.load(agentDir: d) == "", "the box does not show text that is not Talos's")
  }

  @Test func onlyOfficialHttpsHostsAreOffered() {
    for bad in ["http://claude.ai/x", "https://evil.example/claude.ai", "https://claude.ai.evil.example/x", "https://u" + String(UnicodeScalar(64)) + "evil.example/", "file:///etc/passwd",
      "https://evil.example%2fx.claude.ai/a", "https://evil.example%2Eclaude.ai/a", "https://claude.ai%40evil.example/"] {
      #expect(ClaudeLoginScreen.parse(rows: ["visit " + bad]).url == nil, "\(bad)")
    }
  }

  @Test func aLinkedRulesFolderOrFileIsRefusedAndNothingIsWrittenThroughIt() throws {
    let fm = FileManager.default
    let d = try folder()
    let elsewhere = try folder()
    defer { try? fm.removeItem(atPath: d); try? fm.removeItem(atPath: elsewhere) }
    try fm.createDirectory(atPath: d + "/.claude", withIntermediateDirectories: true)
    try fm.createSymbolicLink(atPath: d + "/.claude/rules", withDestinationPath: elsewhere)
    guard case .refused(let why) = OwnerRules.save("x", agentDir: d) else { Issue.record("rules folder link"); return }
    #expect(why == OnboardingText.rulesLink(d + "/.claude/rules"))
    #expect(try fm.contentsOfDirectory(atPath: elsewhere).isEmpty)
    try fm.removeItem(atPath: d + "/.claude/rules")
    try fm.createDirectory(atPath: d + "/.claude/rules", withIntermediateDirectories: true)
    try "mine".write(toFile: elsewhere + "/target.md", atomically: true, encoding: .utf8)
    try fm.createSymbolicLink(atPath: OwnerRules.path(agentDir: d), withDestinationPath: elsewhere + "/target.md")
    guard case .refused = OwnerRules.save("x", agentDir: d) else { Issue.record("file link"); return }
    guard case .refused = OwnerRules.save("", agentDir: d) else { Issue.record("file link, remove"); return }
    #expect(try String(contentsOfFile: elsewhere + "/target.md", encoding: .utf8) == "mine")
  }
}
