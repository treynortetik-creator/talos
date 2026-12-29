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
