import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// A thread whose folder is outside the agent folder, through the real manager and a real tmux: a lead (the `.talos-lead` marker) is not
/// seeded `threads/<id>.state.md` (its fence denies the edit), is told its own BOARD.md and has it named in the state hook's command; any
/// other thread there is still seeded and told the state file's absolute path. The Linux twin is lead-thread-state.test.ts.
@Suite("Worker starts outside the agent folder: a lead's state is its BOARD.md", .serialized, .enabled(if: Rig.hasTmux))
struct WorkerLeadStateStartTests {
  func rig(lead: Bool, markerThread: String = "trip") throws -> (WorkerRig, folder: String) {
    let r = try WorkerRig(threads: ["trip"], maxLive: 3)
    r.hookSource = Rig.hookSource
    r.makeManager()
    let folder = r.root + "/home/trip"
    try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    if lead { try "{\"thread\":\"\(markerThread)\"}\n".write(toFile: folder + "/.talos-lead", atomically: true, encoding: .utf8) }
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},{"id":"trip","name":"trip","kind":"fixed","session":"dedicated","session_opts":{"cwd":"\(folder)"}}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
    return (r, folder)
  }

  func settingsText(_ r: WorkerRig) throws -> String {
    try String(contentsOfFile: WorkerSpec.settingsPath(talosHome: r.talosHome, threadId: "trip"), encoding: .utf8)
      .replacingOccurrences(of: "\\/", with: "/")
  }

  /// What the fake claude was given (its argv, as it logs it).
  func argv(_ r: WorkerRig) -> String { ((try? String(contentsOfFile: r.log, encoding: .utf8)) ?? "").replacingOccurrences(of: "\\/", with: "/") }

  @Test func aLeadIsNotSeededAStateFileAndIsToldItsBoardAndItsHookNamesTheBoard() throws {
    let (r, folder) = try rig(lead: true)
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    #expect(!FileManager.default.fileExists(atPath: r.agentDir + "/threads/trip.state.md"), "no state file seeded for a lead")
    let settings = try settingsText(r)
    #expect(settings.contains("TALOS_APP_THREAD_BOARD='\(folder)/BOARD.md'"), Comment(rawValue: settings))
    #expect(!settings.contains("trip.state.md"), "no allow or deny rule for the state file")
    #expect(argv(r).contains("Keep \(folder)/BOARD.md current"), Comment(rawValue: argv(r)))
    #expect(!argv(r).contains("trip.state.md"))
    #expect(r.lines(r.envLog + ".trip").contains("TALOS_APP_THREAD_STATE=1"))
  }

  @Test func aThreadThatIsNotALeadOutsideTheAgentFolderIsStillSeededAndToldTheAbsolutePath() throws {
    let (r, folder) = try rig(lead: false)
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let file = r.agentDir + "/threads/trip.state.md"
    #expect(try String(contentsOfFile: file, encoding: .utf8) == ThreadStateSeed.template(id: "trip", name: "trip"))
    let settings = try settingsText(r)
    #expect(!settings.contains("TALOS_APP_THREAD_BOARD"))
    #expect(settings.contains("Edit(/\(r.agentDir)/threads/trip.state.md)"))
    #expect(argv(r).contains("Keep \(file) current"), Comment(rawValue: argv(r)))
    #expect(!argv(r).contains("\(folder)/BOARD.md"))
  }

  /// A marker that names another thread (a sub-thread sharing its lead's folder) makes no lead: this thread keeps its state file in
  /// `<folder>/.talos-threads` (seeded there, 0700, told to the hook and allowed for editing), never the lead's BOARD.md, and nothing is
  /// made under the agent folder, where the lead's fence denies every edit.
  @Test func aMarkerThatNamesAnotherThreadKeepsTheStateFileInTheSharedFolder() throws {
    let (r, folder) = try rig(lead: true, markerThread: "garden")
    defer { r.teardown() }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.up("trip") }, "\(r.why("trip"))")
    let file = folder + "/.talos-threads/trip.state.md"
    #expect(try String(contentsOfFile: file, encoding: .utf8) == ThreadStateSeed.template(id: "trip", name: "trip"))
    let mode = try FileManager.default.attributesOfItem(atPath: folder + "/.talos-threads")[.posixPermissions] as? Int
    #expect(mode == 0o700, "\(String(describing: mode))")
    #expect(!FileManager.default.fileExists(atPath: r.agentDir + "/threads/trip.state.md"))
    let settings = try settingsText(r)
    #expect(settings.contains("TALOS_APP_THREAD_BOARD='\(file)'"), Comment(rawValue: settings))
    #expect(settings.contains("Edit(/\(file))"))
    #expect(!settings.contains("Edit(/\(r.agentDir)/threads/trip.state.md)"))
    #expect(argv(r).contains("Keep \(file) current"), Comment(rawValue: argv(r)))
    #expect(!argv(r).contains("\(folder)/BOARD.md") && !argv(r).contains("\(r.agentDir)/threads/trip.state.md"))
  }
}
