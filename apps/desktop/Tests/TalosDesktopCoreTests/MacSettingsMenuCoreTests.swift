import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

// The top menu, Help, sign-in help, the Blocked text, the Settings text boxes and the Quit & Reopen helper
// (fix/mac-settings-menu, from the owner's first real Mac run, 2026-11-01).

@Suite("Settings text boxes follow the config")
struct SettingsDraftsTests {
  func cfg(dir: String, relay: String = "https://relay.example.com", cli: [String] = []) -> DesktopConfig {
    var c = DesktopConfig.defaults
    c.agentDir = dir
    c.relayUrl = relay
    c.talosAppCommand = cli
    return c
  }

  @Test func aBoxHeIsTypingInIsNotOverwritten() {
    var d = SettingsDrafts(from: .defaults)
    d.relay = "https://half-typed"
    d.follow(cfg(dir: "/home/alex/agent", relay: "https://relay.other.example.com"))
    #expect(d.relay == "https://half-typed")
    #expect(d.dir == "/home/alex/agent", "the untouched box still follows")
  }

}

@Suite("Blocked screen text")
struct BlockedTextTests {
  func blocker(_ r: TakeoverCheck.Resource, pid: Int32 = 40, folder: String? = "/home/alex/agent") -> TakeoverCheck.Blocker {
    TakeoverCheck.Blocker(resource: r, holderPid: 42, sessionPid: pid, folder: folder)
  }

}

@Suite("Sign-in help")
struct SignInHelpTests {

}

@Suite("Talos Help")
struct HelpPageTests {

}

@Suite("Top menu spec")
struct AppMenuSpecTests {

}

@Suite("Permissions reopen note")
struct ReopenNoteTests {
}

@Suite("Quit & Reopen helper", .serialized)
struct RelaunchWatchdogTests {
  /// A fake `open` that writes the app path it was given into a marker file.
  func rig() throws -> (dir: URL, opener: String, marker: URL) {
    let dir = TestTemp.url.appendingPathComponent("relaunch-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let marker = dir.appendingPathComponent("opened")
    let opener = dir.appendingPathComponent("fake-open.sh")
    try "#!/bin/sh\necho \"$1 $2 $3\" > '\(marker.path)'\n".write(to: opener, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: opener.path)
    return (dir, opener.path, marker)
  }

  func victim() throws -> Process {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sleep")
    p.arguments = ["60"]
    try p.run()
    return p
  }

  func wait(_ s: Double, _ cond: () -> Bool) -> Bool {
    let end = Date().addingTimeInterval(s)
    while Date() < end { if cond() { return true }; Thread.sleep(forTimeInterval: 0.05) }
    return cond()
  }

  @Test func opensTheAppAfterTheAppIsKilled() throws {
    let r = try rig()
    defer { try? FileManager.default.removeItem(at: r.dir) }
    let v = try victim()
    defer { if v.isRunning { v.terminate() } }
    let w = try #require(
      RelaunchWatchdog.start(pid: v.processIdentifier, app: "/Applications/Fake.app", settleSeconds: "0.1", opener: r.opener))
    defer { if w.isRunning { w.terminate() } }
    Thread.sleep(forTimeInterval: 0.5)
    #expect(!FileManager.default.fileExists(atPath: r.marker.path), "nothing opens while the app is alive")
    kill(v.processIdentifier, SIGKILL)  // what macOS does for Quit & Reopen
    #expect(wait(8) { FileManager.default.fileExists(atPath: r.marker.path) }, "the app was not reopened")
    let said = (try? String(contentsOf: r.marker, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
    // The reopened app is told it is a rescue, so it never cold-starts an agent by itself.
    #expect(said == "/Applications/Fake.app --args \(RelaunchWatchdog.relaunchFlag)")
  }

  @Test func aQuitTheOwnerAskedForNeverReopens() throws {
    let r = try rig()
    defer { try? FileManager.default.removeItem(at: r.dir) }
    let v = try victim()
    let w = try #require(
      RelaunchWatchdog.start(pid: v.processIdentifier, app: "/Applications/Fake.app", settleSeconds: "0.1", opener: r.opener))
    w.terminate()  // the quit path ends the helper first
    w.waitUntilExit()
    // the helper is already reaped (waitUntilExit above), so nothing is left to write the marker once the app dies: no wait needed
    #expect(!w.isRunning)
    kill(v.processIdentifier, SIGKILL)
    v.waitUntilExit()
    #expect(!FileManager.default.fileExists(atPath: r.marker.path))
  }

  @Test func givesUpAfterTheDeadline() throws {
    let r = try rig()
    defer { try? FileManager.default.removeItem(at: r.dir) }
    let v = try victim()
    defer { if v.isRunning { v.terminate() } }
    let w = try #require(
      RelaunchWatchdog.start(pid: v.processIdentifier, app: "/Applications/Fake.app", maxSeconds: 1, settleSeconds: "0.1", opener: r.opener))
    #expect(wait(6) { !w.isRunning }, "the helper must end on its own")
    // the helper was seen to exit above, so nothing is left to write the marker once the app dies: no wait needed
    kill(v.processIdentifier, SIGKILL)
    v.waitUntilExit()
    #expect(!FileManager.default.fileExists(atPath: r.marker.path))
  }

}

@Suite("Voice on this Mac row")
struct VoiceSettingsPageTests {

}
