import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@Suite("Worker starts and the thread's live state file", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerStateStartTests {

  func rig(hook: WorkerHook.BundleSource? = Rig.hookSource) throws -> WorkerRig {
    let r = try WorkerRig(threads: ["trip"], maxLive: 3)
    r.hookSource = hook
    r.makeManager()
    return r
  }

  @Test func aStartNeverOverwritesAnExistingStateFile() throws {
    let r = try rig()
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: r.agentDir + "/threads", withIntermediateDirectories: true)
    try "kept\n".write(toFile: r.agentDir + "/threads/trip.state.md", atomically: true, encoding: .utf8)
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(try String(contentsOfFile: r.agentDir + "/threads/trip.state.md", encoding: .utf8) == "kept\n")
  }
}
