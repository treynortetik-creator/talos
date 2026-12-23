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

@Suite("Sign-in text")
struct SignInTextTests {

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

@Suite("Dock policy follows the windows")
struct ActivationPolicyRuleTests {
}

@Suite("Sign in is offered only when the page says signed out")
struct SignInOfferTests {
}

@Suite("Sign-in panel offer")
struct SignInOfferPanelTests {
}

@Suite("Settings wording")
struct SettingsWordingTests {
}

@Suite("The rescue helper: what only the source can show (source check)")
struct QuitPathSourceTests {
  /// Source of a file in Sources/, comment lines removed. These are the places with no seam a test can set: the Permissions
  /// view's lifetime, the process's own arguments, the notifications every observer in a process would get, and the Settings
  /// switch's refresh. The quits themselves are driven in QuitGuiTests: the menu's Quit and stop-and-quit through the real
  /// actions, and a Dock or Activity Monitor quit through the delegate with the sender set.
  func code(_ rel: String) throws -> String {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<3 { url.deleteLastPathComponent() }
    let text = try String(contentsOf: url.appendingPathComponent("Sources/" + rel), encoding: .utf8)
    return text.split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }.joined(separator: "\n")
  }

  /// The text between the braces of the first body after `marker`.
  func body(_ src: String, after marker: String) throws -> String {
    let at = try #require(src.range(of: marker), "no \(marker) in the source")
    let open = try #require(src[at.upperBound...].firstIndex(of: "{"))
    var depth = 0
    var i = open
    while i < src.endIndex {
      if src[i] == "{" { depth += 1 }
      if src[i] == "}" {
        depth -= 1
        if depth == 0 { return String(src[src.index(after: open)..<i]) }
      }
      i = src.index(after: i)
    }
    throw SourceError.unbalanced
  }

  enum SourceError: Error { case unbalanced }

  @Test func theGrantEndingCancelsItAndARescueNeverColdStarts() throws {
    #expect(try code("TalosDesktop/PermissionsView.swift").contains(".onDisappear { RelaunchGuard.shared.disarm() }"))
    #expect(
      try code("TalosDesktop/SupervisorController.swift").contains(
        "attachOrStart(allowColdStart: cfg.startSessionOnLaunch && !RelaunchWatchdog.isRelaunch(CommandLine.arguments))"))
  }

  /// Quit & Reopen asks politely, which posts willTerminate like any quit: a cancel there kills the very rescue it exists for.
  /// A test cannot post that notification (it would reach every observer in the test process), so the code is read: the guard
  /// observes nothing, and no file that observes willTerminate has anything to do with the guard.
  @Test func noQuitNotificationCancelsTheRescue() throws {
    #expect(!(try code("TalosDesktop/RelaunchGuard.swift")).lowercased().contains("willterminate"))
    var dir = URL(fileURLWithPath: #filePath)
    for _ in 0..<3 { dir.deleteLastPathComponent() }
    dir.appendPathComponent("Sources/TalosDesktop")
    let files = try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".swift") }
    #expect(files.contains("KeepAwake.swift"), "the observer this test is about is still looked at")
    for f in files {
      let text = try code("TalosDesktop/" + f)
      if text.lowercased().contains("willterminate") {  // applicationWillTerminate too
        #expect(!text.contains("RelaunchGuard") && !text.contains("deliberateQuit"), "\(f) observes willTerminate and names the guard")
      }
    }
  }

}
