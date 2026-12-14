import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// A started thread session's real settings.json carries Main's auto-memory and the usage-limit switch (the Swift twin of the
/// bridge's workerMemory), through the real manager and a real private tmux, and the audit line says when the folder has no MEMORY.md.
@Suite("Worker starts and Main's auto-memory", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerMemoryStartTests {
  func rig() throws -> WorkerRig {
    let r = try WorkerRig(threads: ["trip"], maxLive: 3)
    r.hookSource = Rig.hookSource
    r.makeManager()
    r.mgr.tune { $0.auditLogPath = r.root + "/audit.log" }
    return r
  }

  func settings(_ r: WorkerRig) throws -> [String: Any] {
    let text = try String(contentsOfFile: WorkerSpec.settingsPath(talosHome: r.talosHome, threadId: "trip"), encoding: .utf8)
    return try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
  }

  func audit(_ r: WorkerRig) -> String { (try? String(contentsOfFile: r.root + "/audit.log", encoding: .utf8)) ?? "" }

  func start(_ r: WorkerRig) throws {
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
  }

  @Test func aStartedThreadsSettingsHoldMainsDefaultFolderAndTheUsageSwitch() throws {
    let r = try rig()
    defer { r.teardown() }
    try start(r)
    let j = try settings(r)
    let slug = MainAutoMemory.slug(try TestTemp.real(r.agentDir))
    #expect(j["autoMemoryEnabled"] as? Bool == true)
    #expect(j["autoMemoryDirectory"] as? String == r.root + "/home/.claude/projects/\(slug)/memory", "\(String(describing: j["autoMemoryDirectory"]))")
    #expect(j["autoContinueAtUsageLimit"] as? Bool == true)
    #expect(audit(r).contains("worker_memory_dir_empty thread=trip"), "no MEMORY.md yet: \(audit(r))")
  }

  @Test func mainsOwnFolderWithAMemoryFileIsMirroredAndNotReportedEmpty() throws {
    let r = try rig()
    defer { r.teardown() }
    let mem = r.root + "/home/notes-memory"
    try FileManager.default.createDirectory(atPath: mem, withIntermediateDirectories: true)
    try "# memory\n".write(toFile: mem + "/MEMORY.md", atomically: true, encoding: .utf8)
    try FileManager.default.createDirectory(atPath: r.root + "/home/.claude", withIntermediateDirectories: true)
    try #"{"autoMemoryDirectory":"~/notes-memory"}"#.write(toFile: r.root + "/home/.claude/settings.json", atomically: true, encoding: .utf8)
    try start(r)
    #expect(try settings(r)["autoMemoryDirectory"] as? String == mem)
    #expect(!audit(r).contains("worker_memory_dir_"), "\(audit(r))")
  }

  @Test func theOwnersUsageSwitchOffIsWrittenFalseAndAMemoryOffMainGivesJustTheSwitch() throws {
    let r = try rig()
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: r.root + "/home/.claude", withIntermediateDirectories: true)
    try #"{"autoMemoryEnabled":false}"#.write(toFile: r.root + "/home/.claude/settings.json", atomically: true, encoding: .utf8)
    var cfg = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: r.talosHome + "/config.json"))) as? [String: Any])
    cfg["auto_continue_at_limit"] = false
    try JSONSerialization.data(withJSONObject: cfg).write(to: URL(fileURLWithPath: r.talosHome + "/config.json"))
    try start(r)
    let j = try settings(r)
    #expect(j["autoContinueAtUsageLimit"] as? Bool == false)
    #expect(j["autoMemoryEnabled"] as? Bool == false && j["autoMemoryDirectory"] == nil)
  }

  @Test func aRelativeFolderInMainsSettingsTurnsMemoryOffAndSaysSo() throws {
    let r = try rig()
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: r.root + "/home/.claude", withIntermediateDirectories: true)
    try #"{"autoMemoryDirectory":"mem"}"#.write(toFile: r.root + "/home/.claude/settings.json", atomically: true, encoding: .utf8)
    try start(r)
    let j = try settings(r)
    // B6: an unknown Main setting writes false (it used to leave the key out, which gave a private second memory)
    #expect(j["autoMemoryEnabled"] as? Bool == false && j["autoMemoryDirectory"] == nil)
    #expect(audit(r).contains("worker_memory_dir_unknown thread=trip"), "\(audit(r))")
  }
}
