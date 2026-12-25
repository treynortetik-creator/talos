import Foundation
import Testing

@testable import TalosDesktopCore

// Review fixes on fix/mac-settings-menu: drafts vs Adopt, the sign-in text, the Quit & Reopen rescue, the Dock policy.

@Suite("Settings drafts: commit, then Adopt")
struct SettingsDraftsCommitTests {
  func cfg(dir: String, relay: String = "https://relay.example.com") -> DesktopConfig {
    var c = DesktopConfig.defaults
    c.agentDir = dir
    c.relayUrl = relay
    return c
  }

  @Test func aFolderSavedWithReturnIsFollowedByALaterAdopt() {
    var d = SettingsDrafts(from: .defaults)
    d.dir = "/home/alex/x"  // typed, Return pressed: written to the config
    d.saved(cfg(dir: "/home/alex/x"))
    d.follow(cfg(dir: "/home/alex/real"))  // Adopt
    #expect(d.dir == "/home/alex/real", "a committed value is not unsaved typing")
    #expect(d.pending(against: cfg(dir: "/home/alex/real")).dir == nil, "closing Settings writes nothing")
  }

  @Test func aBoxLeftUnsavedAtAdoptTimeDoesNotOverwriteTheAdoptOnClose() {
    var d = SettingsDrafts(from: .defaults)
    d.dir = "/home/alex/half"  // typed, never saved
    d.follow(cfg(dir: "/home/alex/real"))  // Adopt
    #expect(d.dir == "/home/alex/half", "he is still typing: the box is left alone")
    #expect(d.pending(against: cfg(dir: "/home/alex/real")).dir == nil, "but closing does not undo the Adopt")
  }
}

@Suite("Quit & Reopen rescue rules")
struct RescueRulesTests {
  @Test func aQuitFromTheDockIsDeliberateButMacOSsOwnAskIsNot() {
    #expect(RelaunchWatchdog.isDeliberateQuit(senderBundleId: "com.apple.dock"))
    #expect(RelaunchWatchdog.isDeliberateQuit(senderBundleId: "com.apple.ActivityMonitor"))
    #expect(!RelaunchWatchdog.isDeliberateQuit(senderBundleId: "com.apple.systempreferences"))
    #expect(!RelaunchWatchdog.isDeliberateQuit(senderBundleId: "com.apple.tccd"))
    #expect(!RelaunchWatchdog.isDeliberateQuit(senderBundleId: nil), "an unknown sender keeps the rescue")
  }
}

@Suite("The rescue helper: what only the source can show (source check)")
struct QuitPathSourceTests {
  /// A file in Sources/TalosDesktop without its comment lines: these three places have no seam a test can set.
  func code(_ file: String) throws -> String {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<3 { url.deleteLastPathComponent() }
    let text = try String(contentsOf: url.appendingPathComponent("Sources/TalosDesktop/" + file), encoding: .utf8)
    return text.split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }.joined(separator: "\n")
  }

  @Test func theGrantEndingCancelsItARescueNeverColdStartsAndAQuitNeverCancelsIt() throws {
    #expect(try code("PermissionsView.swift").contains(".onDisappear { RelaunchGuard.shared.disarm() }"))
    #expect(
      try code("SupervisorController.swift").contains(
        "attachOrStart(allowColdStart: cfg.startSessionOnLaunch && !RelaunchWatchdog.isRelaunch(CommandLine.arguments))"))
    #expect(!(try code("RelaunchGuard.swift")).lowercased().contains("willterminate"), "Quit & Reopen posts it too")
  }
}
