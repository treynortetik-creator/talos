import Foundation
import Testing

@testable import TalosDesktopCore

// Review fixes on fix/mac-settings-menu: drafts vs Adopt, the sign-in text, the Quit & Reopen rescue, the Dock policy.

@Suite("Settings drafts: commit, then Adopt")
struct SettingsDraftsCommitTests {
  func cfg(dir: String, relay: String = "https://relay.example.com") -> DesktopConfig {
    var c = DesktopConfig.defaults
    (c.agentDir, c.relayUrl) = (dir, relay)
    return c
  }

  @Test func aBoxLeftUnsavedAtAdoptTimeDoesNotOverwriteTheAdoptOnClose() {
    var d = SettingsDrafts(from: .defaults), other = d
    (d.dir, other.relay) = ("/home/alex/half", "https://half-typed")  // typed, never saved
    other.follow(cfg(dir: "/home/alex/real"))
    #expect(other.relay == "https://half-typed" && other.dir == "/home/alex/real")
    d.follow(cfg(dir: "/home/alex/real", relay: "https://relay.other.example.com"))  // Adopt
    #expect(d.dir == "/home/alex/half", "he is still typing: the box is left alone")
    #expect(d.relay == "https://relay.other.example.com", "the untouched box still follows")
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
