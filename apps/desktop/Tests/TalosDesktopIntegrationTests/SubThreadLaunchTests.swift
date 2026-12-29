import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// A sub-thread's session through the real seams: a private tmux server, the fake claude, a fake HOME and Talos home.
@Suite("Sub-thread launch", .serialized, .enabled(if: Rig.hasTmux))
struct SubThreadLaunchTests {
  /// `par` (folder `home/par`, list github+notes) and a sub-thread `sub` whose `session_opts` is `subOpts` (JSON text), with `parentId` as its parent.
  func config(_ r: WorkerRig, subOpts: String, parentId: String = "par", parentOpts: String? = nil) throws {
    let opts = parentOpts ?? #"{"cwd":"\#(r.home)/par","mcp_allow":["github","notes"]}"#
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":3},"threads":[{"id":"general","kind":"fixed"},
    {"id":"par","kind":"fixed","session":"dedicated","session_opts":\(opts)},
    {"id":"sub","kind":"fixed","session":"dedicated","parent_id":"\(parentId)","session_opts":\(subOpts)}]}
    """.write(toFile: r.talosHome + "/config.json", atomically: true, encoding: .utf8)
  }

  /// The rig with the manager ticking; `subOpts` gets the fake home.
  /// `parentOpts` gets the fake home too. The config is whole before the manager's first tick: a tick reads it once and takes the wakes
  /// under that read, so a config rewritten after ticking has started can be missed by a tick that is already running (a wake taken
  /// under the old config). `prepare` runs before ticking for the same reason (folders the config points at).
  func rig(
    parentId: String = "par", parentOpts: ((String) -> String)? = nil, prepare: (WorkerRig) throws -> Void = { _ in },
    _ subOpts: (String) -> String
  ) throws -> WorkerRig {
    let r = try WorkerRig(scenario: "review-worker.sh")
    r.env["FAKE_ARGV_DUMP"] = r.root + "/argv"
    r.env["FAKE_STATE_DIR"] = r.root + "/fake-state"
    try r.fenceWorld(projects: ["par"])
    try prepare(r)
    try config(r, subOpts: subOpts(r.home), parentId: parentId, parentOpts: parentOpts?(r.home))
    r.manager(busyWindow: 0.5)
    r.mgr.startTicking()
    return r
  }

  func servers(_ r: WorkerRig, _ id: String) throws -> Set<String> {
    let data = try #require(FileManager.default.contents(atPath: r.talosHome + "/workers/\(id)/mcp/mcp.json"))
    let j = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    return Set((j?["mcpServers"] as? [String: Any] ?? [:]).keys)
  }

  @Test func aSubWhoseFolderLeadsOutOfItsParentDoesNotStartAndNothingIsMade() throws {
    for path in ["/par/../esc/x", "/other/x"] {
      let r = try rig { #"{"cwd":"\#($0)\#(path)"}"# }
      defer { r.teardown() }
      try r.wake("sub")
      #expect(r.wait(10) { r.state("sub") == "failed" }, "\(path): \(r.why("sub"))")
      #expect(r.entry("sub")?.error?.code == "start_failed", "\(path)")
      #expect(r.entry("sub")?.error?.detail?.contains("sub-thread folder") == true, "\(path): \(String(describing: r.entry("sub")?.error))")
      #expect(!FileManager.default.fileExists(atPath: r.home + "/esc") && !FileManager.default.fileExists(atPath: r.home + "/other"), "\(path)")
      #expect(r.starts.isEmpty, "no session was started")
    }
  }

  @Test func aSubWithItsOwnExistingFolderOutsideItsParentRunsThereAndIsNotParked() throws {
    let r = try rig { #"{"cwd":"\#($0)/own"}"# }
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: r.home + "/own", withIntermediateDirectories: true)
    try r.wake("sub")
    #expect(r.wait(10) { r.up("sub") }, "\(r.why("sub"))")
    #expect(r.wait(3) { r.entry("sub")?.launched != nil })
    #expect(r.entry("sub")?.launched?.cwd == r.home + "/own")
    // it stays up well past the settle time: a running own-folder child is not judged "outside" and parked
    #expect(!r.wait(2) { !r.up("sub") }, "\(r.why("sub"))")
    #expect(r.up("sub"))
  }

  @Test func nothingIsMadeInsideAParentFolderNoSessionMayUse() throws {
    let r = try rig(
      parentOpts: { #"{"cwd":"\#($0)/.claude/par"}"# },
      prepare: { try FileManager.default.createDirectory(atPath: $0.home + "/.claude/par", withIntermediateDirectories: true) }
    ) { #"{"cwd":"\#($0)/.claude/par/new"}"# }
    defer { r.teardown() }
    try r.wake("sub")
    #expect(r.wait(10) { r.state("sub") == "failed" }, "\(r.why("sub"))")
    #expect(!FileManager.default.fileExists(atPath: r.home + "/.claude/par/new"))
    #expect(r.starts.isEmpty)
  }

  @Test func aSubsMcpListIsItsOwnLimitedToItsParentsAndWhatWasDroppedIsNotLaunched() throws {
    let r = try rig { #"{"cwd":"\#($0)/par/s","mcp_allow":["github","zzz"]}"# }
    defer { r.teardown() }
    try r.wake("sub")
    #expect(r.wait(10) { r.up("sub") }, "\(r.why("sub"))")
    #expect(try servers(r, "sub") == ["talos-app", "github"])
    #expect(r.entry("sub")?.launched?.mcp_allow == ["github"])
  }

  @Test func aSubWithNoFolderOfItsOwnRunsInItsParentsFolderBesideTheParent() throws {
    let r = try rig { _ in "{}" }
    defer { r.teardown() }
    try r.wake("par")
    #expect(r.wait(10) { r.up("par") }, "\(r.why("par"))")
    try r.wake("sub")
    #expect(r.wait(10) { r.up("sub") }, "not folder_claimed: \(r.why("sub"))")
    #expect(r.wait(3) { r.entry("sub")?.launched != nil })
    #expect(r.entry("sub")?.launched?.cwd == r.home + "/par")
    #expect(r.starts.count == 2, "the parent and the child both started")
    // it stays up well past the settle time: a running shared-folder child is not judged "outside" and parked
    #expect(!r.wait(2) { !r.up("sub") }, "\(r.why("sub"))")
  }
}
