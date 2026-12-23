import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor

/// The update check (`--update-check`) decides "no file" and "cannot read it" the way the supervisor does (WorkersFileRead.look): a
/// workers.json that is there and unreadable must never read as "no sessions running", which would let an update restart proceed blind.
@Suite("Update check: workers.json that cannot be read", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerUpdateCheckFileTests {
  static func manager(_ r: WorkerRig, home: String) -> WorkerManager {
    let o = WorkerManager.Options(
      talosHome: home, agentDir: r.agentDir, claudePath: Rig.fixtures + "/claude", permissionFlag: nil, tmux: "/usr/bin/false",
      tmuxConf: "/nonexistent")
    let e = r.env
    return WorkerManager(options: o, probe: LiveSystem(loginEnv: { e }), baseEnv: { e })
  }

  static func isUnreadable(_ o: WorkerManager.UpdateCheckOutcome) -> Bool {
    if case .unreadable = o { return true }
    return false
  }

  @Test func aPathUnderAFileIsUnreadableNotNoSessions() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    let file = r.root + "/afile"
    try "x".write(toFile: file, atomically: true, encoding: .utf8)
    let out = Self.manager(r, home: file).updateCheck(loginEnvKnown: true)
    #expect(Self.isUnreadable(out), "ENOTDIR read as no file: \(out)")
  }

}
