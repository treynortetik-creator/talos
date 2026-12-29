import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The developer thread fence, Mac half (owner ruling 2026-11-15; the Linux twin is apps/bridge worker-config.ts `threadFenceOn` and
/// worker-spec.ts). Off ONLY for config.json's `"dev": {"thread_fence": false}`: a thread session then gets no Talos-home deny and so
/// the same access Main has. Main's deny rules, the guards, `extraDeny`, the settings-file deny and a lead folder's own deny stay.
@Suite("Developer thread fence")
struct DevThreadFenceTests {
  func off(_ t: FenceTree, mainDeny: [String] = []) -> WorkerSpec.Inputs {
    var i = fenceInputs(t, mainDeny: mainDeny)
    i.threadFence = false
    return i
  }

  @Test func aConfigFileThatCannotBeReadKeepsTheFence() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let path = t.talosHome + "/config.json"
    try Data(#"{"dev":{"thread_fence":false}}"#.utf8).write(to: URL(fileURLWithPath: path))
    #expect(!WorkerFence.threadFenceOn(configJSON: FileManager.default.contents(atPath: path)))
    chmod(path, 0o000)
    defer { chmod(path, 0o600) }
    // root reads anything; elsewhere the read fails and the fence holds
    if getuid() != 0 { #expect(WorkerFence.threadFenceOn(configJSON: FileManager.default.contents(atPath: path))) }
  }

  @Test func aLeadKeepsItsOwnFenceWithTheThreadFenceOff() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    // a lead's folder settings in the shape `talos-app lead init` writes (lead/settings.ts): its roots include the Talos home, the
    // vault and the credential folders, denied whole to the readers and the writers
    let roots = [t.talosHome, t.home + "/private-agent-vault", t.home + "/.ssh"]
    let leadDeny = ["Read", "Grep", "Glob", "Edit", "Write"].flatMap { tool in roots.flatMap { ["\(tool)(/\($0)/**)", "\(tool)(/\($0))"] } }
    try t.write(t.cwd + "/.claude/settings.json", ["permissions": ["deny": leadDeny]])
    let spec = try WorkerSpec.build(off(t))
    let deny = denyList(spec)
    for r in ["Read(/\(t.talosHome)/**)", "Read(/\(t.home)/private-agent-vault/**)", "Read(/\(t.home)/.ssh/**)"] {
      #expect(deny.contains(r), "\(r)")
    }
    for r in leadDeny { #expect(deny.contains(r), "\(r)") }
  }

  @Test func aSpecBuiltOffIsRefusedWhereTheSupervisorsReadIsOn() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let open = try WorkerSpec.build(off(t))
    try open.validate(threadFence: false)
    // the spec cannot vouch for itself: without the supervisor's own "off" it is checked as fenced, and refused
    #expect(throws: WorkerSpec.BuildError.fenceMissing) { try open.validate() }
    #expect(throws: WorkerSpec.BuildError.fenceMissing) { try open.validate(threadFence: true) }
    // a fenced spec passes either way: more deny is never refused
    let fenced = try WorkerSpec.build(fenceInputs(t))
    try fenced.validate(threadFence: false)
    try fenced.validate()
  }

  @Test func aSpecThatLeavesItsOwnHookOrSettingsWritableIsRefused_fenceOnOrOff() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    func stripped(_ spec: WorkerSpec, _ drop: (String) -> Bool) throws -> WorkerSpec {
      var out = spec
      var obj = try #require(jsonObject(spec.settingsJSON))
      var perms = try #require(obj["permissions"] as? [String: Any])
      perms["deny"] = (perms["deny"] as? [String] ?? []).filter { !drop($0) }
      obj["permissions"] = perms
      out.settingsJSON = String(decoding: try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]), as: UTF8.self)
      return out
    }
    let all = Set(WorkerFence.workerFilesDeny(talosHome: t.talosHome))
    let open = try WorkerSpec.build(off(t))
    #expect(throws: WorkerSpec.BuildError.workerFilesOpen) { try stripped(open) { all.contains($0) }.validate(threadFence: false) }
    // one rule short is refused too
    let hook = "Edit(/\(t.talosHome)/workers/**)"
    #expect(throws: WorkerSpec.BuildError.workerFilesOpen) { try stripped(open) { $0 == hook }.validate(threadFence: false) }
    let fenced = try WorkerSpec.build(fenceInputs(t))
    #expect(throws: WorkerSpec.BuildError.workerFilesOpen) { try stripped(fenced) { all.contains($0) }.validate() }
  }
}
