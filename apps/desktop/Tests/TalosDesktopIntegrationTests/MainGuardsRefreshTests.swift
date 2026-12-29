import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// The guards' refresh at each start of Main (SupervisorGuardsRefresh.swift): the real supervisor, a real pty, the fake claude, and the
/// fake bun (Fixtures/fake-claude/fake-bun: what it prints, writes and exits with is set through files in the Talos home, since the
/// refresh runs in an environment of its own that carries nothing from desktop.json).
private let fakeBun = Rig.fixtures + "/fake-bun"
private let fakeCli: String = Rig.realPath(Rig.fixtures + "/../fake-checkout/apps/bridge/src/cli.ts")
private let sha = String(repeating: "a", count: 64)

private func guardsRig(scenario: String = "idle.sh", configure: (inout DesktopConfig) -> Void = { _ in }) throws -> Rig {
  try Rig(.direct, scenario: scenario) { c in
    c.args = ["--dangerously-skip-permissions"]
    configure(&c)
  }
}

/// A hook command in the shape install writes (before or after the fail-closed fallback, both are read).
private func hookCommand(bun: String, cli: String, talosHome: String) -> String {
  "\"\(bun)\" \"\(cli)\" guard-hook --config \"\(talosHome)/guards/guards-\(sha).json\" --sha \(sha)"
}

private func settingsJSON(_ r: Rig, deny: [String], bun: String = fakeBun, cli: String = fakeCli) throws -> Data {
  let o: [String: Any] = [
    "permissions": ["deny": deny],
    "hooks": ["PreToolUse": [["matcher": "Bash", "hooks": [["type": "command", "command": hookCommand(bun: bun, cli: cli, talosHome: r.talosHome)]]]]],
  ]
  return try JSONSerialization.data(withJSONObject: o, options: [.sortedKeys, .withoutEscapingSlashes])
}

private func installGuards(_ r: Rig, deny: [String], bun: String = fakeBun, cli: String = fakeCli) throws {
  try FileManager.default.createDirectory(atPath: r.talosHome + "/guards", withIntermediateDirectories: true)
  try settingsJSON(r, deny: deny, bun: bun, cli: cli).write(to: URL(fileURLWithPath: GuardsSettings.path(talosHome: r.talosHome)))
}

/// What the fake bun does at its next run.
private func fake(_ r: Rig, output: String? = nil, exit: Int32? = nil, writes: Data? = nil) throws {
  let d = r.talosHome + "/fake-guards"
  try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
  if let output { try Data((output + "\n").utf8).write(to: URL(fileURLWithPath: d + "/output")) }
  if let exit { try Data("\(exit)".utf8).write(to: URL(fileURLWithPath: d + "/exit")) }
  if let writes { try writes.write(to: URL(fileURLWithPath: d + "/write")) }
}

private func calls(_ r: Rig) -> [String] {
  ((try? String(contentsOfFile: r.talosHome + "/fake-guards/calls", encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
}

private func startMain(_ r: Rig, starts: Int = 1) {
  r.start()
  #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) && r.starts.count == starts }, "\(r.phase()), starts \(r.starts)")
}

private func restartMain(_ r: Rig, starts: Int) {
  r.sup.restartCold()
  #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count >= starts && isRunning(r.phase()) }, "\(r.starts)")
}

private func launchDeny(_ r: Rig) -> [String]? {
  guard let d = FileManager.default.contents(atPath: GuardsSettings.mainLaunchPath(talosHome: r.talosHome)), let o = SettingsJSON.object(d)
  else { return nil }
  return (o["permissions"] as? [String: Any])?["deny"] as? [String]
}
private func rows(_ r: Rig) -> [String] { r.audit.split(separator: "\n").map(String.init).filter { $0.contains("guards_refresh") } }

@Suite("Main's start refreshes the installed guards", .serialized)
struct MainGuardsRefreshTests {

  @Test func theBridgesCommandRunsFromTheInstalledCheckoutWithTheFixedBunAndNothingFromDesktopJsonBeforeMainReadsTheGuards() throws {
    let r = try guardsRig()
    defer { r.teardown() }
    try installGuards(r, deny: ["Bash(old:*)"])
    try fake(r, output: "guards refresh: changed rules", writes: try settingsJSON(r, deny: ["Bash(new:*)"]))
    startMain(r)
    #expect(calls(r) == ["\(fakeCli) guards refresh | PATH=/usr/bin:/bin:/usr/sbin:/sbin | FAKE=0"], "no desktop.json env: \(calls(r))")
    // Main started under what the refresh wrote: it ran first
    #expect(launchDeny(r) == ["Bash(new:*)", NyxEntry.deny], "\(String(describing: launchDeny(r)))")
    #expect(rows(r).count == 1 && rows(r)[0].hasSuffix("guards_refreshed changed=rules"), "\(rows(r))")
    #expect(!r.audit.contains("Bash(new"), "no rule in the audit log")
    #expect(r.phonePosts.isEmpty, "a rules change alone is said in the log: \(r.phonePosts)")
    restartMain(r, starts: 2)
    #expect(calls(r).count == 2, "each start of Main")
  }

  @Test func aFailureIsSaidInTheLogAndOnThePhoneOnceAndMainStillStartsUnderTheGuardsAsTheyWere() throws {
    let r = try guardsRig()
    defer { r.teardown() }
    try installGuards(r, deny: ["Bash(old:*)"])
    try fake(r, output: "guards refresh: refused damaged", exit: 1)
    startMain(r)
    #expect(rows(r).last?.hasSuffix("guards_refresh_failed why=damaged") == true, "\(rows(r))")
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains(GuardsRefresh.notUpdatedLine) } }, "\(r.posts)")
    #expect(launchDeny(r) == ["Bash(old:*)", NyxEntry.deny])
    restartMain(r, starts: 2)
    usleep(300_000)
    #expect(r.phonePosts.filter { $0.contains(GuardsRefresh.notUpdatedLine) }.count == 1, "once per run: \(r.phonePosts)")
  }
}

/// Fable R1-1: what a session can edit never chooses the bun or the checkout the hook is pinned to.
@Suite("Main's guards refresh: a session folder is never pinned", .serialized)
struct MainGuardsRefreshSessionFolderTests {
  /// A gutted copy of the checkout in the agent folder, whose "bun" leaves a mark if it ever runs.
  func plantCopy(_ r: Rig) throws -> (cli: String, bun: String, mark: String) {
    let copy = r.agentDir + "/talos-app"
    try FileManager.default.createDirectory(atPath: copy + "/apps/bridge/src", withIntermediateDirectories: true)
    try Data("// gutted\n".utf8).write(to: URL(fileURLWithPath: copy + "/apps/bridge/src/cli.ts"))
    let mark = r.root + "/planted-ran"
    let bun = copy + "/bun"
    try Data("#!/bin/sh\ntouch '\(mark)'\necho 'guards refresh: changed bun'\n".utf8).write(to: URL(fileURLWithPath: bun))
    chmod(bun, 0o755)
    return (Rig.realPath(copy + "/apps/bridge/src/cli.ts"), Rig.realPath(bun), mark)
  }

  @Test func aCheckoutInTheAgentFolderIsRefusedAuditedAndToldWithThePinsUntouched() throws {
    let r = try guardsRig()
    defer { r.teardown() }
    r.tuneOptions = { $0.guardsTmpRoots = [] }  // the rig lives in a temp folder: only the agent folder is what refuses here
    r.makeSupervisor()
    let planted = try plantCopy(r)
    try installGuards(r, deny: ["Bash(old:*)"], cli: planted.cli)
    let before = FileManager.default.contents(atPath: GuardsSettings.path(talosHome: r.talosHome))
    startMain(r)
    #expect(rows(r).last?.hasSuffix("guards_refresh_failed why=checkout in a session folder") == true, "\(rows(r))")
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains(GuardsRefresh.notUpdatedLine) } }, "\(r.posts)")
    #expect(FileManager.default.contents(atPath: GuardsSettings.path(talosHome: r.talosHome)) == before, "pins untouched")
    #expect(calls(r).isEmpty && !FileManager.default.fileExists(atPath: planted.mark), "nothing ran")
  }
}

/// The install already on a Mac, as the writer before the refresh made it, met by the real bridge CLI at Main's start. Copies of a real
/// bun stand for two Homebrew versions in a scratch "Cellar" (APFS clones; the real Cellar is only read). Needs a bun to copy.
@Suite("Main's start refreshes an install made before the refresh existed", .serialized)
struct MainGuardsRefreshExistingInstallTests {
  static let repo: String = Rig.realPath(
    URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().path)
  static let bun: String? = {
    let env = ProcessInfo.processInfo.environment
    let path = (env["PATH"] ?? "").split(separator: ":").map(String.init) + ["/opt/homebrew/bin", "/usr/local/bin", NSHomeDirectory() + "/.bun/bin"]
    return path.map { $0 + "/bun" }.first { FileManager.default.isExecutableFile(atPath: $0) }.map(Rig.realPath)
  }()

  static func cellarBun(_ root: String, _ version: String) throws -> String {
    let dir = root + "/Cellar/bun/\(version)/bin"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try FileManager.default.copyItem(atPath: try #require(bun), toPath: dir + "/bun")
    return dir + "/bun"
  }

  static func hookCommand(_ talosHome: String) throws -> String {
    let d = try #require(FileManager.default.contents(atPath: GuardsSettings.path(talosHome: talosHome)))
    let o = try #require(SettingsJSON.object(d))
    let pre = try #require((o["hooks"] as? [String: Any])?["PreToolUse"] as? [[String: Any]])
    return try #require((pre.first?["hooks"] as? [[String: Any]])?.first?["command"] as? String)
  }

  @Test(.enabled(if: bun != nil)) func theFirstStartRePinsBunAndMovesTheRulesToTheirOwnFileAndTheSecondIsANoOp() throws {
    // the old writer loads the bridge's rules, which import this tree's packages: without them it is said, never a cryptic exit
    guard FileManager.default.fileExists(atPath: Self.repo + "/node_modules") else {
      Issue.record("\(Self.repo)/node_modules is missing (run pnpm install): the old install-guards writer was not run")
      return
    }
    let scratch = Rig.realPath(TestTemp.base) + "/guards-existing-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: scratch, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: scratch) }
    let old = try Self.cellarBun(scratch, "1.3.11")
    let new = try Self.cellarBun(scratch, "1.4.4")
    // the PATH's bun after `brew upgrade bun`: a link into the new version's folder (the old one still there)
    try FileManager.default.createDirectory(atPath: scratch + "/bin", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: scratch + "/bin/bun", withDestinationPath: new)

    let r = try Rig(.direct, scenario: "idle.sh") { c in c.args = ["--dangerously-skip-permissions"] }
    defer { r.teardown() }
    // the scratch Cellar lives in a temp folder, which a real refresh refuses: this test's bun list names it, and no temp folder is refused
    r.tuneOptions = { $0.guardsBunCandidates = [scratch + "/bin/bun"]; $0.guardsTmpRoots = [] }
    r.makeSupervisor()
    // install-guards as it was (c28d7fbd's writer lines), run by the old bun, for this checkout
    let writer = Self.repo + "/apps/desktop/Tests/Fixtures/guards/install-guards-c28d7fbd.ts"
    let w = ProcessRunner.run(
      [old, writer, Self.repo, r.talosHome, Self.repo, r.home + "/.claude", r.home],
      env: ["PATH": "/usr/bin:/bin", "HOME": r.home], timeout: 60)
    #expect(w.ok, "\(w.err)")
    let before = try Self.hookCommand(r.talosHome)
    #expect(before.hasPrefix("\"\(old)\" \"\(Self.repo)/apps/bridge/src/cli.ts\" guard-hook --config \"\(r.talosHome)/guards/guards.json\""), "\(before)")

    startMain(r)
    let after = try Self.hookCommand(r.talosHome)
    // the bridge's own shape: bun with --no-env-file and the checkout's bunfig (install.ts `hookCommand`), so a session folder's bunfig.toml and .env are never read
    #expect(
      after.contains("exec \"\(new)\" --no-env-file --config=\"\(Self.repo)/apps/bridge/bunfig.toml\" \"\(Self.repo)/apps/bridge/src/cli.ts\" guard-hook"),
      "\(after)")
    // `rules` too: that writer hooked Bash and the write tools only, and the hook now also sees Read and Grep (a saved key, #2464)
    #expect(rows(r).count == 1 && rows(r).first?.hasSuffix("guards_refreshed changed=rules,bun,settings") == true, "\(rows(r))")
    // the rules in their own file, named by their hash, and the hook names it
    let rulesPath = try #require(after.components(separatedBy: "--config \"").dropFirst().first?.components(separatedBy: "\"").first)
    let rules = try #require(FileManager.default.contents(atPath: rulesPath))
    #expect(rulesPath.hasSuffix("/guards-\(SpecHash.hex(rules)).json"))
    #expect(after.contains("--sha \(SpecHash.hex(rules))"))
    #expect((try #require(SettingsJSON.object(rules)))["checkout"] as? String == Self.repo)
    // the re-pinned hook runs as Claude Code runs it, and denies a write to the guards
    let call = #"{"hook_event_name":"PreToolUse","tool_name":"Write","tool_input":{"file_path":"\#(r.talosHome)/guards/x.json","content":"{}"}}"#
    let input = scratch + "/call.json"
    try Data(call.utf8).write(to: URL(fileURLWithPath: input))
    let hook = ProcessRunner.run(["/bin/sh", "-c", "(\(after)) < '\(input)'"], env: ["PATH": "/usr/bin:/bin", "HOME": r.home], timeout: 30)
    #expect(hook.status == 0 && hook.out.contains("\"permissionDecision\":\"deny\""), "\(hook.status) \(hook.out) \(hook.err)")

    // the second start: nothing changed, nothing written, no row
    let settingsPath = GuardsSettings.path(talosHome: r.talosHome)
    let stamp = { () -> String in
      var st = stat()
      _ = stat(settingsPath, &st)
      return "\(st.st_ino) \(st.st_mtimespec.tv_sec).\(st.st_mtimespec.tv_nsec)"
    }
    let was = stamp()
    r.sup.restartCold()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count >= 2 }, "\(r.starts)")
    #expect(stamp() == was)
    #expect(rows(r).count == 1, "\(r.audit)")
  }
}
