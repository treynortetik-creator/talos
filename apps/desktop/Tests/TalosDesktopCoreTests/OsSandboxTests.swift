import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The opt-in OS sandbox, Mac half ("Extra lock on protected files", config.json `os_sandbox`; the TypeScript twin is
/// apps/bridge/src/guards/os-sandbox.ts). Every test works in a throwaway root made here (`talos-osbx-`), never the real Talos home.

/// A throwaway root with `Home`, `Agent`, a kit release and the owner's `.claude`, made under a case-mixed name (the capitals tell a
/// path's real spelling from its lower-case form). `cleanup` takes any file lock off first: a locked file cannot be removed.
final class SbxTree {
  let base: String  // the real path of the root's parent
  let root: String
  var home: String { root + "/Home" }
  var agent: String { root + "/Agent" }
  var kit: String { root + "/Kit" }
  var claudeDir: String { root + "/UserHome/.claude" }

  /// `spaced`: the root's name has a space in it (`Fx ROOT`), so the agent folder, the kit and every path built from them do too.
  /// `parent`: where the throwaway root is made; a test that binds a Unix socket in the tree passes a short one (sun_path holds 104 bytes).
  init(spaced: Bool = false, parent: String = TestTemp.base) throws {
    let made = (parent as NSString).appendingPathComponent("talos-osbx-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: made, withIntermediateDirectories: true)
    base = try TestTemp.real(made)
    root = base + (spaced ? "/Fx ROOT" : "/FxROOT")
    for d in [home, agent, kit, claudeDir] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
  }

  func cleanup() {
    unlockAll(base)
    try? FileManager.default.removeItem(atPath: base)
  }

  private func unlockAll(_ dir: String) {
    guard let e = FileManager.default.enumerator(atPath: dir) else { return }
    for case let n as String in e { _ = lchflags(dir + "/" + n, 0) }
  }

  @discardableResult func file(_ rel: String, _ text: String = "x\n", under: String? = nil) throws -> String {
    let p = (under ?? root) + "/" + rel
    try FileManager.default.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try Data(text.utf8).write(to: URL(fileURLWithPath: p))
    return p
  }

  func link(_ rel: String, to target: String) throws {
    let p = root + "/" + rel
    try FileManager.default.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: p, withDestinationPath: target)
  }

  /// Every protected file the preflight looks at, in place with link count 1.
  func protectedHome() throws {
    for n in ["config.json", "devices.json", "bridge.key", "supervisor.json", "secret-backend"] { try file("Home/" + n) }
    try file("Home/secrets/item")
    try file("Home/launch/run.sh")
  }

  var trusted: OsSandbox.TrustedBridge?

  /// A bridge clone (`Clone/apps/bridge`) and a bun, as Talos would have recorded them, and the `.mcp.json` entry Talos writes for them.
  func talosBridge() throws {
    try file("Clone/apps/bridge/bunfig.toml", "[test]\n")
    try file("Clone/apps/bridge/src/server.ts", "1\n")
    try file("Bun/bin/bun", "#!/bin/sh\n")
    trusted = .init(bun: root + "/Bun/bin/bun", bridgeDir: root + "/Clone/apps/bridge")
  }

  func input(loadsProject: Bool = true, gitConfigCount: Int = 0, ownerExcludes: [String] = []) -> OsSandbox.Input {
    var i = OsSandbox.Input(
      talosHome: home, userHome: root + "/UserHome", folder: agent, claudeDir: claudeDir, gitConfigCount: gitConfigCount,
      loadsProject: loadsProject, ownerExcludes: ownerExcludes)
    i.trustedBridge = trusted
    // the kit sits in a temp folder here: a session can write there, so no writable roots unless a test names some (the default, the shared temp folders, would refuse every kit)
    i.writableRoots = []
    return i
  }

  /// `prepare` with this tree's kit release as the kit folder, and the excludes file written by `AtomicFile`.
  func prepare(dry: Bool = false, loadsProject: Bool = true) -> OsSandbox.Prepared {
    OsSandbox.prepare(input(loadsProject: loadsProject), dry: dry, kitDir: kit)
  }

  /// A hard link to `rel` (under the root), made outside the tree, as an earlier unsandboxed process could have made it.
  func hardLink(_ rel: String) throws {
    let other = base + "/Elsewhere"
    try FileManager.default.createDirectory(atPath: other, withIntermediateDirectories: true)
    guard Darwin.link(root + "/" + rel, other + "/sneaky-\(UUID().uuidString.prefix(6))") == 0 else { throw POSIXError(.EPERM) }
  }
}

func sbxJSON(_ o: Any) -> String { OsSandbox.canonical(o) }

@Suite("OS sandbox: the same settings as the TypeScript side")
struct OsSandboxParityTests {
  static let fixtures: String = {
    let here = URL(fileURLWithPath: #filePath)
    return here.appendingPathComponent("../../Fixtures/os-sandbox").standardized.path
  }()

  /// `{ROOT}` is the case's root, `{REL}` the same without its leading "/" (a path read from "/"), `{TOP}` its first folder (a python -m module's top):
  /// the recipe's tokens, as apps/bridge/test/os-sandbox-parity.test.ts fills them.
  static func filled(_ text: String, _ root: String) -> String {
    text.replacingOccurrences(of: "{ROOT}", with: root).replacingOccurrences(of: "{REL}", with: String(root.dropFirst()))
      .replacingOccurrences(of: "{TOP}", with: root.split(separator: "/", omittingEmptySubsequences: true).first.map(String.init) ?? "")
  }

  /// Builds `entries` under the tree's root; an `absolute` one is made at its own path (and its folder removed by the caller's cleanup list).
  static func build(_ entries: [[String: Any]], in t: SbxTree, absolutes: inout [String]) throws {
    for e in entries {
      let rel = try #require(e["path"] as? String)
      if e["absolute"] as? Bool == true {
        let dir = (rel as NSString).deletingLastPathComponent
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try Data(((e["text"] as? String) ?? "").utf8).write(to: URL(fileURLWithPath: rel))
        // the file only, unless the recipe says its folder is its own (a file made directly in /tmp must not take /tmp with it)
        absolutes.append(e["removeDir"] as? Bool == true ? dir : rel)
      } else if let target = e["link"] as? String {
        if e["replace"] as? Bool == true { try? FileManager.default.removeItem(atPath: t.root + "/" + rel) }
        try t.link(rel, to: target)
      } else {
        let made = try t.file(rel, Self.filled((e["text"] as? String) ?? "", t.root))
        if e["executable"] as? Bool == true { chmod(made, 0o755) }
        if let twin = e["hardlinkTo"] as? String {
          let to = t.root + "/" + twin
          try FileManager.default.createDirectory(atPath: (to as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
          try? FileManager.default.removeItem(atPath: to)
          #expect(Darwin.link(t.root + "/" + rel, to) == 0)
        }
      }
    }
  }

  /// The tree the recipe describes, built under `<temp>/FxROOT` exactly as apps/bridge/test/os-sandbox-parity.test.ts builds it; then each case
  /// (the tree and its own entries) gives the refusal of a start, or nothing.
  @Test func theSettingsAndTheRefusalsForTheFixtureTreeAreTheGoldenTheSwiftSideMade() throws {
    let recipe = try #require(
      JSONSerialization.jsonObject(with: try Data(contentsOf: URL(fileURLWithPath: Self.fixtures + "/recipe.json"))) as? [String: Any])
    let base = try #require(recipe["entries"] as? [[String: Any]])
    var absolutes: [String] = []
    defer { for d in absolutes { try? FileManager.default.removeItem(atPath: d) } }
    let t = try SbxTree()
    defer { t.cleanup() }
    try Self.build(base, in: t, absolutes: &absolutes)
    var input = OsSandbox.Input(
      talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.root + "/Agent", claudeDir: t.root + "/UserHome/.claude",
      gitConfigCount: try #require(recipe["gitConfigCount"] as? Int), ownerExcludes: try #require(recipe["ownerExcludes"] as? [String]))
    input.kitDir = t.root + "/Kit"
    func trusted(_ raw: Any?, _ t: SbxTree) -> OsSandbox.TrustedBridge? {
      guard let o = raw as? [String: Any], let bun = o["bun"] as? String, let dir = o["bridgeDir"] as? String else { return nil }
      return .init(bun: t.root + "/" + bun, bridgeDir: t.root + "/" + dir, bunInTemp: o["bunInTemp"] as? Bool ?? false)
    }
    input.trustedBridge = trusted(recipe["trustedBridge"], t)
    let pieces = try OsSandbox.settings(input)
    // the root's real spelling as a token, then its lower-case form (the capitals of FxROOT keep the two apart): the TypeScript test's tokens
    func tokens(_ x: String, _ root: String) -> String {
      x.replacingOccurrences(of: root, with: "<BASE>").replacingOccurrences(of: root.lowercased(), with: "<base>")
    }
    func refusal(_ t: SbxTree, _ args: [String] = [], _ bridge: OsSandbox.TrustedBridge? = nil, writable: [String] = [], folder: String = "Agent", loadsProject: Bool = true) -> Any {
      // a whole start, as `prepare` runs it: the home's preflight first, then the folder's checks (nothing written)
      var i = OsSandbox.Input(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.root + "/" + folder, claudeDir: t.root + "/UserHome/.claude", loadsProject: loadsProject)
      i.launchArgs = args
      i.trustedBridge = bridge
      // the kit sits in the root, a temp folder: no writable roots unless the case names some (paths from the root, `.` is the root)
      i.writableRoots = writable.map { OsSandboxPaths.resolve(t.root, $0) }
      let r = OsSandbox.prepare(i, dry: true, kitDir: t.root + "/Kit")
      if case .refused(let why) = r { return tokens(why, t.root) }
      return NSNull()
    }
    let baseBridge = input.trustedBridge
    var cases: [String: Any] = ["the plain tree": refusal(t, [], baseBridge)]
    for c in try #require(recipe["cases"] as? [[String: Any]]) {
      let ct = try SbxTree()
      defer { ct.cleanup() }
      try Self.build(base + (try #require(c["entries"] as? [[String: Any]])), in: ct, absolutes: &absolutes)
      let bridge = c.keys.contains("trustedBridge") ? trusted(c["trustedBridge"], ct) : baseBridge.map { OsSandbox.TrustedBridge(bun: ct.root + "/" + String($0.bun.dropFirst(t.root.count + 1)), bridgeDir: ct.root + "/" + String($0.bridgeDir.dropFirst(t.root.count + 1)), bunInTemp: $0.bunInTemp) }
      cases[try #require(c["name"] as? String)] = refusal(ct, c["launchArgs"] as? [String] ?? [], bridge, writable: c["writableRoots"] as? [String] ?? [], folder: c["folder"] as? String ?? "Agent", loadsProject: c["loadsProject"] as? Bool ?? true)
    }
    let names: [String: Any] = [
      "denyWrite": OsSandbox.denyWriteNames, "denyRead": OsSandbox.denyReadNames, "workerFiles": Array(OsSandbox.workerControlNames.prefix(18)),
      "cacheEnv": Dictionary(uniqueKeysWithValues: OsSandbox.cacheEnv),
      // the names the locked MCP file is built from
      "ownerCacheKeys": OsSandboxMcpHarden.ownerCacheKeys, "mcpJson": OsSandboxMcpHarden.jsonFormat, "mcpLauncher": OsSandboxMcpHarden.launcherText,
      "mcpFiles": [
        "main": String(OsSandboxMcp.mainPath(talosHome: "/H").dropFirst("/H/".count)),
        "worker": String(OsSandboxMcp.workerPath(talosHome: "/H", threadId: "<id>").dropFirst("/H/".count)),
        "launcher": String(OsSandboxMcp.launcherPath(talosHome: "/H").dropFirst("/H/".count)),
        "tmp": String(OsSandboxMcp.tmpPath(talosHome: "/H").dropFirst("/H/".count)),
      ],
      "mcpCwd": OsSandboxMcpHarden.mcpCwd,
    ]
    // the locked MCP file of each case of the recipe: its text (the root as a token) and the names left out, or the refusal
    var mcp: [String: Any] = [:]
    for c in try #require(recipe["mcpCases"] as? [[String: Any]]) {
      let ct = try SbxTree()
      defer { ct.cleanup() }
      try Self.build(base + (try #require(c["entries"] as? [[String: Any]])), in: ct, absolutes: &absolutes)
      let env = (c["env"] as? [String: String] ?? [:]).mapValues { Self.filled($0, ct.root) }
      let bridge = trusted(recipe["trustedBridge"], ct)
      let loads = c["loadsProject"] as? Bool ?? true
      let folder = ct.root + "/" + (c["folder"] as? String ?? "Agent")
      let input = OsSandboxMcp.ThreadInput(
        context: .init(
          talosHome: ct.root + "/TalosHome", userHome: ct.root + "/UserHome", folder: folder, env: env,
          writableRoots: (c["writableRoots"] as? [String] ?? []).map { ct.root + "/" + $0 },
          // the other folders a session can write: configured thread and lead folders (paths from the root)
          folders: (c["folders"] as? [String] ?? []).map { ct.root + "/" + $0 }),
        agentDir: ct.root + "/Agent", claudeDir: ct.root + "/UserHome/.claude", threadId: "T1", allow: c["allow"] as? [String], loadsProject: loads,
        trusted: bridge, managedDir: ct.root + "/NoManaged")
      let name = try #require(c["name"] as? String)
      switch OsSandboxMcp.planThread(input, dry: true) {
      case .refused(let why): mcp[name] = ["refusal": tokens(why, ct.root)]
      case .plan(let p):
        // what each one was left out for (words only, never a value): a twin that leaves a server out for another reason fails
        var why: [String: String] = [:]
        for l in p.leftOut { why[l.name] = tokens(l.why, ct.root) }
        mcp[name] = ["configJSON": tokens(String(decoding: p.configJSON, as: UTF8.self), ct.root), "leftOut": p.leftOut.map { $0.name }.sorted(), "leftOutWhy": why]
      }
    }
    // the --mcp-config files Main starts with: the servers folded in (and what is told), and the files no session may edit
    func byCodeUnit(_ a: [String]) -> [String] { a.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) } }
    var mcpFold: [String: Any] = [:]
    for c in try #require(recipe["mcpFoldCases"] as? [[String: Any]]) {
      let ct = try SbxTree()
      defer { ct.cleanup() }
      try Self.build(base + (try #require(c["entries"] as? [[String: Any]])), in: ct, absolutes: &absolutes)
      let ctx = OsSandboxMcp.ContextInput(
        talosHome: ct.root + "/TalosHome", userHome: ct.root + "/UserHome", folder: ct.root + "/Agent", env: [:],
        writableRoots: (c["writableRoots"] as? [String] ?? []).map { ct.root + "/" + $0 })
      let fold = OsSandboxMcp.foldFlags(
        (c["args"] as? [String] ?? []).map { Self.filled($0, ct.root) }, cwd: ct.root + "/Agent", read: { try? String(contentsOfFile: $0, encoding: .utf8) },
        writable: OsSandboxMcp.mcpWritableRoots(ctx))
      mcpFold[try #require(c["name"] as? String)] = [
        "servers": byCodeUnit(Array(fold.extra.keys)), "args": fold.args.map { tokens($0, ct.root) }, "warnings": fold.warnings.map { tokens($0, ct.root) },
      ]
    }
    var mcpDeny: [String: Any] = [:]
    for c in try #require(recipe["mcpDenyCases"] as? [[String: Any]]) {
      let ct = try SbxTree()
      defer { ct.cleanup() }
      try Self.build(base + (try #require(c["entries"] as? [[String: Any]])), in: ct, absolutes: &absolutes)
      let files = OsSandboxMcp.mcpConfigFiles((c["args"] as? [String] ?? []).map { Self.filled($0, ct.root) }, cwd: ct.root + "/Agent")
      let rules = OsSandboxMcp.lockedMainDenyRules(
        userHome: ct.root + "/UserHome", claudeDir: ct.root + "/UserHome/.claude", configHome: ct.root + "/UserHome", mcpFiles: files)
      mcpDeny[try #require(c["name"] as? String)] = [
        "files": byCodeUnit(files.map { tokens($0, ct.root) }),
        "mainDeny": byCodeUnit(rules.filter { r in files.contains { r.contains($0) } }.map { tokens($0, ct.root) }),
      ]
    }
    let whole = OsSandbox.canonical([
      "names": names, "cases": cases, "mcp": mcp, "mcpFold": mcpFold, "mcpDeny": mcpDeny,
      "pieces": ["sandbox": pieces.sandbox, "env": pieces.env, "excludes": ["path": pieces.excludesPath, "lines": pieces.excludesLines]],
    ])
    let text = tokens(whole, t.root)
    // OSBX_DUMP=<file> writes what was built beside the golden, to read a difference; the golden itself is never rewritten but by UPDATE_GOLDEN
    if let dump = ProcessInfo.processInfo.environment["OSBX_DUMP"] { try? text.write(toFile: dump, atomically: true, encoding: .utf8) }
    let goldenURL = URL(fileURLWithPath: Self.fixtures + "/golden.json")
    // MADE FROM THE SWIFT OUTPUT (the TypeScript side was changing in parallel): UPDATE_GOLDEN=1 writes it; it must be checked against the
    // TypeScript builder when that lands, and a difference there is a bug on one side to settle, not a golden to refresh
    if ProcessInfo.processInfo.environment["UPDATE_GOLDEN"] == "1" {
      let pretty = try JSONSerialization.data(withJSONObject: try JSONSerialization.jsonObject(with: Data(text.utf8)), options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes])
      try pretty.write(to: goldenURL)
    }
    // the golden's own layout is free (the repository formats its JSON): its parsed value in the one canonical text is what is compared
    let goldenValue = try JSONSerialization.jsonObject(with: try Data(contentsOf: goldenURL))
    #expect(text == OsSandbox.canonical(goldenValue))
  }
}

@Suite("OS sandbox: the settings it builds")
struct OsSandboxSettingsTests {
  @Test func aProtectedNameThatIsAlreadyALinkIsEmittedByWhereItLeads() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.protectedHome()
    try FileManager.default.removeItem(atPath: t.home + "/devices.json")
    try t.file("Other/real.json")
    try t.link("Home/devices.json", to: t.root + "/Other/real.json")
    let write = try #require((try OsSandbox.settings(t.input()).sandbox["filesystem"] as? [String: Any])?["denyWrite"] as? [String])
    #expect(write.contains(t.root + "/Other/real.json"))
    #expect(!write.contains(t.home + "/devices.json"))
  }

  @Test func theBlockAndEnvAreMergedAndAnOldSandboxKeepsOnlyItsNetwork() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.protectedHome()
    let p = try OsSandbox.settings(t.input())
    let out = OsSandbox.with(
      ["env": ["A": "1"], "sandbox": ["enabled": false, "excludedCommands": ["x"], "network": ["allowedDomains": ["example.com"]]]], p)
    let env = try #require(out["env"] as? [String: String])
    #expect(env["A"] == "1" && env["GIT_CONFIG_COUNT"] == "1")
    let sb = try #require(out["sandbox"] as? [String: Any])
    #expect(sb["enabled"] as? Bool == true && sb["excludedCommands"] == nil)
    #expect((sb["network"] as? [String: Any])?["allowedDomains"] as? [String] == ["example.com"])
    // (the supervisor's own block has no network of its own: a spec is built fresh, so the two are the same there)
    let fresh = OsSandbox.with(["env": ["A": "1"]], p)
    #expect(OsSandbox.carries(fresh, p))
    // a block a session changed is not the one the supervisor built
    var tampered = fresh
    var tsb = try #require(fresh["sandbox"] as? [String: Any])
    tsb["allowUnsandboxedCommands"] = true
    tampered["sandbox"] = tsb
    #expect(!OsSandbox.carries(tampered, p))
  }

  @Test func aConfigFileOnDiskThatCannotBeReadKeepsTheLastStateAndAnAbsentOneIsOff() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    #expect(OsSandbox.switchState(talosHome: t.home) == .off)
    // never on before: a broken file is off
    try t.file("Home/config.json", "{ not json")
    guard case .unreadable(_, let never) = OsSandbox.switchState(talosHome: t.home) else { Issue.record("a broken file is off"); return }
    #expect(!never)
    #expect(!FileManager.default.fileExists(atPath: t.home + "/" + OsSandbox.switchRecordName), "a damaged file writes no record")
    // turned on and read once: the record says on, and damage now keeps it on, whichever way the file is damaged
    try Data(#"{"os_sandbox":true}"#.utf8).write(to: URL(fileURLWithPath: t.home + "/config.json"))
    #expect(OsSandbox.switchState(talosHome: t.home) == .on)
    #expect(try String(contentsOfFile: t.home + "/" + OsSandbox.switchRecordName, encoding: .utf8) == "on\n")
    try Data("{ not json".utf8).write(to: URL(fileURLWithPath: t.home + "/config.json"))
    guard case .unreadable(_, let kept) = OsSandbox.switchState(talosHome: t.home) else { Issue.record("a broken file is on or off"); return }
    #expect(kept)
    chmod(t.home + "/config.json", 0)
    defer { chmod(t.home + "/config.json", 0o600) }
    guard case .unreadable(_, let keptAgain) = OsSandbox.switchState(talosHome: t.home) else { Issue.record("an unopenable file is on or off"); return }
    #expect(keptAgain)
    // turned off and read once: damage keeps it off
    chmod(t.home + "/config.json", 0o600)
    try Data(#"{"os_sandbox":false}"#.utf8).write(to: URL(fileURLWithPath: t.home + "/config.json"))
    #expect(OsSandbox.switchState(talosHome: t.home) == .off)
    try Data("".utf8).write(to: URL(fileURLWithPath: t.home + "/config.json"))
    guard case .unreadable(_, let offKept) = OsSandbox.switchState(talosHome: t.home) else { Issue.record("an empty file is on or off"); return }
    #expect(!offKept)
  }

  /// The record is trusted only as a plain file in a real folder: a pipe is never opened (this would hang), a link, a folder or a second name is no record.
  @Test func aRecordThatIsAPipeALinkAFolderOrHasASecondNameIsNoRecordAndIsNeverOpened() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let dir = t.home + "/config-history"
    let rec = t.home + "/" + OsSandbox.switchRecordName
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try Data("{ nope".utf8).write(to: URL(fileURLWithPath: t.home + "/config.json"))
    #expect(mkfifo(rec, 0o600) == 0)
    #expect(!OsSandbox.switchState(talosHome: t.home).isOn, "a pipe: not opened, off")
    unlink(rec)
    let elsewhere = t.home + "/says-on"
    try Data("on\n".utf8).write(to: URL(fileURLWithPath: elsewhere))
    #expect(symlink(elsewhere, rec) == 0)
    #expect(!OsSandbox.switchState(talosHome: t.home).isOn, "a symlink to a file that says on")
    unlink(rec)
    try FileManager.default.createDirectory(atPath: rec, withIntermediateDirectories: true)
    #expect(!OsSandbox.switchState(talosHome: t.home).isOn, "a folder")
    try FileManager.default.removeItem(atPath: rec)
    try Data("on\n".utf8).write(to: URL(fileURLWithPath: rec))
    #expect(OsSandbox.switchState(talosHome: t.home).isOn, "a plain file is a record")
    #expect(link(rec, t.home + "/second-name") == 0)
    #expect(!OsSandbox.switchState(talosHome: t.home).isOn, "a second name")
    unlink(t.home + "/second-name")
    try Data(String(repeating: " ", count: 64).appending("on").utf8).write(to: URL(fileURLWithPath: rec))
    #expect(!OsSandbox.switchState(talosHome: t.home).isOn, "too big")
    // the folder itself: a link to a real folder that holds an "on" record, and a file
    try FileManager.default.removeItem(atPath: dir)
    let real = t.home + "/real-folder"
    try FileManager.default.createDirectory(atPath: real, withIntermediateDirectories: true)
    try Data("on\n".utf8).write(to: URL(fileURLWithPath: real + "/os-sandbox-last"))
    #expect(symlink(real, dir) == 0)
    #expect(!OsSandbox.switchState(talosHome: t.home).isOn, "the folder is a link")
    unlink(dir)
    try Data("on\n".utf8).write(to: URL(fileURLWithPath: dir))
    #expect(!OsSandbox.switchState(talosHome: t.home).isOn, "the folder is a file")
  }

  /// Writing: never through a linked or non-folder, one report for an on that could not be kept, and only the record's own entry is removed.
  @Test func theRecordIsNeverWrittenThroughALinkAndAnOnThatCouldNotBeKeptIsReported() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    let dir = t.home + "/config-history"
    let real = t.home + "/real-folder"
    try FileManager.default.createDirectory(atPath: real, withIntermediateDirectories: true)
    #expect(symlink(real, dir) == 0)
    try Data(#"{"os_sandbox":true}"#.utf8).write(to: URL(fileURLWithPath: t.home + "/config.json"))
    var told = 0
    #expect(OsSandbox.switchState(talosHome: t.home, onNotRecorded: { told += 1 }) == .on)
    #expect(told == 1)
    #expect(!FileManager.default.fileExists(atPath: real + "/os-sandbox-last"), "not written through the link")
    unlink(dir)
    try Data("mine".utf8).write(to: URL(fileURLWithPath: dir))
    #expect(!OsSandbox.rememberSwitch(talosHome: t.home, on: true))
    #expect(try String(contentsOfFile: dir, encoding: .utf8) == "mine")
    unlink(dir)
    // a pipe, a folder or a link in the record's place goes (that entry only); a plain record takes its place and the sibling and the target stay
    for make in [{ (p: String) in _ = mkfifo(p, 0o600) }, { (p: String) in try? FileManager.default.createDirectory(atPath: p + "/inner", withIntermediateDirectories: true) }, { (p: String) in _ = symlink(real + "/target", p) }] as [(String) -> Void] {
      try? FileManager.default.removeItem(atPath: dir)
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      try Data("stays".utf8).write(to: URL(fileURLWithPath: dir + "/sibling"))
      try Data("untouched".utf8).write(to: URL(fileURLWithPath: real + "/target"))
      make(t.home + "/" + OsSandbox.switchRecordName)
      #expect(OsSandbox.rememberSwitch(talosHome: t.home, on: true))
      var st = stat()
      #expect(lstat(t.home + "/" + OsSandbox.switchRecordName, &st) == 0 && st.st_mode & S_IFMT == S_IFREG)
      #expect(try String(contentsOfFile: t.home + "/" + OsSandbox.switchRecordName, encoding: .utf8) == "on\n")
      #expect(try String(contentsOfFile: dir + "/sibling", encoding: .utf8) == "stays")
      #expect(try String(contentsOfFile: real + "/target", encoding: .utf8) == "untouched")
    }
  }
}

@Suite("OS sandbox: a start is refused, in one plain line")
struct OsSandboxRefusalTests {
  @Test func aHardLinkMadeBeforeTheStartIsRefusedNamingTheFileAndTheFix() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.protectedHome()
    try t.hardLink("Home/config.json")
    let line = "config.json has another name on this disk (a hard link); remove the other link, then start again"
    #expect(OsSandbox.preflight(talosHome: t.home) == line)
    #expect(t.prepare() == .refused(line))
  }

  /// The bridge's word that a hook's card is open (issue 1890) is checked like the other files between it and the app.
  @Test func aLinkForAThreadsHookCardFileIsRefused() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.protectedHome()
    try t.file("Home/workers/atlas/hook-card.json", "{}")
    #expect(OsSandbox.preflight(talosHome: t.home) == nil, "control: the plain file is fine")
    try FileManager.default.removeItem(atPath: t.home + "/workers/atlas/hook-card.json")
    try t.file("Other/real")
    try t.link("Home/workers/atlas/hook-card.json", to: t.root + "/Other/real")
    #expect(OsSandbox.preflight(talosHome: t.home) == "workers/atlas/hook-card.json is a symbolic link; remove it, then start again")
  }

  @Test func aFolderLinkThatLeadsOutsideTheKitReleaseIsRefusedAndOneIntoItIsNot() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.protectedHome()
    try t.file("Kit/hooks/stop.sh")
    try t.file("Else/hooks/x.sh")
    try t.link("Agent/hooks", to: t.kit + "/hooks")
    guard case .ready = t.prepare() else { Issue.record("a link into the kit release is the kit's own"); return }
    try FileManager.default.removeItem(atPath: t.agent + "/hooks")
    try t.link("Agent/hooks", to: t.root + "/Else/hooks")
    #expect(t.prepare() == .refused("hooks is a symbolic link that does not lead into the kit release (\(t.kit)); put the kit's link back (run the kit's install again), then start again"))
  }

  @Test func aDeepTreeBeyondTheCapIsRefusedNeverSkipped() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    var budget = 3
    try t.file("Home/launch/a")
    try t.file("Home/launch/b")
    try t.file("Home/launch/c")
    try t.file("Home/launch/d")
    #expect(OsSandbox.entryProblem(t.home + "/launch", "launch", &budget) == "launch holds too many entries to check; clear it out, then start again")
  }
}

@Suite("OS sandbox: what the settings and .mcp.json run outside the sandbox")
struct OsSandboxCommandTests {
  func hooks(_ command: String, event: String = "PreToolUse") -> String {
    #"{"hooks":{"\#(event)":[{"hooks":[{"type":"command","command":"\#(command)"}]}]}}"#
  }
  func tree(spaced: Bool = false) throws -> SbxTree {
    let t = try SbxTree(spaced: spaced)
    try t.protectedHome()
    try t.file("Kit/hooks/stop.sh")
    try t.file("Kit/scripts/x.sh")
    try t.link("Agent/hooks", to: t.kit + "/hooks")
    try t.link("Agent/scripts", to: t.kit + "/scripts")
    return t
  }
  func notKits(_ file: String, _ what: String) -> OsSandbox.Prepared {
    .refused("\(file) runs \(what), which is not the kit's own; move it to your user settings (~/.claude/settings.json), then start again")
  }
  @Test func aUserHookThatIsALinkIntoTheSessionFolderIsRefusedAndOneToAFileOutsideIsAllowed() throws {
    // the recipe cannot place this hook (its root is a temp folder, and a user hook there is refused whatever it is), so the check is called with no temp roots
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Agent/tools/hook.sh")
    try t.file("Kit/outside.sh")
    try t.link("Home/bin/in.sh", to: t.agent + "/tools/hook.sh")
    try t.link("Home/bin/out.sh", to: t.kit + "/outside.sh")
    #expect(!OsSandboxFolder.userCommandOK(t.home + "/bin/in.sh", t.agent, sessionWritable: []), "a link at the last name into the session folder")
    #expect(!OsSandboxFolder.userCommandOK("/usr/bin/true; " + t.home + "/bin/in.sh", t.agent, sessionWritable: []))
    #expect(OsSandboxFolder.userCommandOK(t.home + "/bin/out.sh", t.agent, sessionWritable: []), "a link to a file outside")
    #expect(OsSandboxFolder.userCommandOK(t.kit + "/outside.sh", t.agent, sessionWritable: []))
  }

  /// A folder whose path has a space in it (a real folder made here, `Fx ROOT/Agent`): the folder variable is replaced inside one word, so the path
  /// stays one word, and the kit-link check still tells the kit's links from a folder of the same name.
  @Test func aFolderWithASpaceInItsPathStillRunsTheKitsOwnCommandsThroughItsLinksAndRefusesWhatLeavesThem() throws {
    let t = try tree(spaced: true)
    defer { t.cleanup() }
    #expect(t.agent.contains(" "))
    try t.file(".claude/settings.json", #"{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"\"$CLAUDE_PROJECT_DIR\"/hooks/stop.sh"},{"type":"command","command":"\"${CLAUDE_PROJECT_DIR}\"/hooks/stop.sh"},{"type":"command","command":"bash \"$CLAUDE_PROJECT_DIR/scripts/x.sh\""}]}]}}"#, under: t.agent)
    guard case .ready = t.prepare() else { Issue.record("the kit's own commands are refused in a folder with a space: \(t.prepare())"); return }
    // a real folder named hooks is the folder's own, however the command spells the path
    try FileManager.default.removeItem(atPath: t.agent + "/hooks")
    try t.file("Agent/hooks/stop.sh")
    #expect(t.prepare() == notKits(t.agent + "/.claude/settings.json", "the Stop hook (number 1)"))
    // a quoted path with a space that is not the kit's own is refused, and so is one that only starts like the folder
    for cmd in ["\\\"\(t.root)/Else Where/x.sh\\\"", "\\\"$CLAUDE_PROJECT_DIR/other dir/x.sh\\\"", "\\\"$CLAUDE_PROJECT_DIR\\\"/tools/guard.sh",
      "\\\"$CLAUDE_PROJECT_DIR\\\"/hooks/stop.sh\\u0000"] {
      try t.file(".claude/settings.json", hooks(cmd), under: t.agent)
      guard case .refused(let why) = t.prepare() else { Issue.record("\(cmd) was allowed"); continue }
      #expect(why.contains("which is not the kit's own"), "\(why)")
    }
  }

  @Test func theKeychainsRuleNamesTheTargetWhenTheFolderIsItselfALink() throws {
    let t = try tree()
    defer { t.cleanup() }
    let lib = t.root + "/UserHome/Library"
    try FileManager.default.createDirectory(atPath: lib + "/Moved", withIntermediateDirectories: true)
    try t.link("UserHome/Library/Keychains", to: lib + "/Moved")
    let read = try #require((try OsSandbox.settings(t.input()).sandbox["filesystem"] as? [String: Any])?["denyRead"] as? [String])
    #expect(read.contains(lib + "/Moved"))
    #expect(!read.contains(lib + "/Keychains"))
  }
}

@Suite("OS sandbox: a lead's folder (the layout `talos-app lead init` makes)")
struct OsSandboxLeadTests {
  /// The kit's own lead templates, from this checkout (the files `lead init` copies into `.claude/hooks`).
  static let templates: String = {
    URL(fileURLWithPath: #filePath).appendingPathComponent("../../../../../kit/templates/lead").standardized.path
  }()

  /// A lead folder as `lead init` makes it (the sandbox profile: settings with the lead's keys, two hooks copied from the templates, no `hooks` link), and the
  /// clone Talos recorded, holding the same templates.
  func lead(spaced: Bool = false) throws -> SbxTree {
    let t = try SbxTree(spaced: spaced)
    try t.protectedHome()
    try t.talosBridge()
    for n in ["turn-start.sh", "board-stop.sh"] {
      let body = try String(contentsOfFile: Self.templates + "/" + n, encoding: .utf8)
      try t.file("Clone/kit/templates/lead/" + n, body)
      try t.file("Agent/.claude/hooks/" + n, body)
    }
    try t.file("Agent/.claude/settings.json", """
      {"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false},"permissions":{"deny":["Read(/x/**)"]},
       "enableAllProjectMcpServers":false,"disableClaudeAiConnectors":true,"env":{"XDG_CACHE_HOME":"/x"},
       "hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"\\"$CLAUDE_PROJECT_DIR\\"/.claude/hooks/turn-start.sh"}]}],
                "Stop":[{"hooks":[{"type":"command","command":"\\"$CLAUDE_PROJECT_DIR\\"/.claude/hooks/board-stop.sh"}]}]}}
      """)
    for n in ["CLAUDE.md", "BOARD.md", "decisions.md", ".talos-lead"] { try t.file("Agent/" + n, "x\n") }
    return t
  }
  func notKits(_ t: SbxTree, _ c: String) -> OsSandbox.Prepared {
    .refused("\(t.agent)/.claude/settings.json runs \(c), which is not the kit's own; move it to your user settings (~/.claude/settings.json), then start again")
  }

  @Test func aLinkInPlaceOfALeadHookAndAMissingRecordAreRefused() throws {
    let t = try lead()
    defer { t.cleanup() }
    try FileManager.default.removeItem(atPath: t.agent + "/.claude/hooks/board-stop.sh")
    try t.link("Agent/.claude/hooks/board-stop.sh", to: t.root + "/Clone/kit/templates/lead/board-stop.sh")
    guard case .refused = t.prepare() else { Issue.record("a link was allowed"); return }
    try FileManager.default.removeItem(atPath: t.agent + "/.claude/hooks/board-stop.sh")
    try t.file("Agent/.claude/hooks/board-stop.sh", try String(contentsOfFile: Self.templates + "/board-stop.sh", encoding: .utf8))
    guard case .ready = t.prepare() else { Issue.record("refused with the right content"); return }
    t.trusted = nil
    guard case .refused = t.prepare() else { Issue.record("with no record there is no template to compare with"); return }
  }
}

@Suite("OS sandbox: one start")
struct OsSandboxStartTests {
  @Test func theExcludesFileIsWrittenForTheSessionAndAPlantedLinkIsNeverWrittenThrough() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.protectedHome()
    guard case .ready(let p) = t.prepare() else { Issue.record("refused"); return }
    let text = try String(contentsOfFile: t.home + "/sandbox/gitignore", encoding: .utf8)
    #expect(text.hasPrefix(".bashrc\n") && text.hasSuffix(".cache/\n") && p.excludesPath == t.home + "/sandbox/gitignore")
    // a link planted at sandbox/ (made outside): the write goes nowhere else
    try FileManager.default.removeItem(atPath: t.home + "/sandbox")
    try t.file("Else/keep")
    try t.link("Home/sandbox", to: t.root + "/Else")
    let r = t.prepare()
    // the preflight does not walk sandbox/ (the app's own), so the write step is the one that refuses
    #expect(r == .refused("\(t.home)/sandbox is a symbolic link; remove it, then start again"))
    #expect(try FileManager.default.contentsOfDirectory(atPath: t.root + "/Else") == ["keep"])
  }
}

@Suite("OS sandbox: Main's settings and a thread's")
struct OsSandboxLaunchTests {
  let home = "/home/alex/.talos"

  func pieces() throws -> (SbxTree, OsSandbox.Pieces) {
    let t = try SbxTree()
    try t.protectedHome()
    return (t, try OsSandbox.settings(t.input()))
  }

  @Test func guardsThatCannotBeReadOrAFileThatCannotBeWrittenStopMainRatherThanStartItWithoutTheLock() throws {
    let (t, p) = try pieces()
    defer { t.cleanup() }
    let unreadable = GuardsSettings.applyingToMain(to: [], talosHome: home, sandbox: { .ready(p) }, read: { _ in Data("not json".utf8) })
    #expect(unreadable.refusal?.hasSuffix("and the extra lock on protected files (OS sandbox) is NOT active, so Main is not started") == true)
    #expect(unreadable.args.isEmpty)
    struct Disk: Error {}
    let unwritable = GuardsSettings.applyingToMain(
      to: [], talosHome: home, sandbox: { .ready(p) }, read: { _ in Data("{}".utf8) }, write: { _, _ in throw Disk() })
    #expect(unwritable.refusal?.hasSuffix("so Main is not started") == true && unwritable.args.isEmpty)
    // the same two with the switch off keep today's behaviour: the guards' file goes in and a warning says what is off
    let off = GuardsSettings.applyingToMain(to: [], talosHome: home, read: { _ in Data("not json".utf8) })
    #expect(off.refusal == nil && off.warnings.count == 1)
  }

  @Test func aThreadSessionsSettingsCarryItAndASpecWithoutItIsRefused() throws {
    let f = try FenceTree()
    defer { f.cleanup() }
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.protectedHome()
    let p = try OsSandbox.settings(.init(talosHome: t.home, userHome: f.home, folder: f.cwd, claudeDir: f.claudeDir))
    var i = fenceInputs(f)
    i.osSandbox = p
    let spec = try WorkerSpec.build(i)
    let settings = try #require(jsonObject(spec.settingsJSON))
    #expect(OsSandbox.carries(settings, p))
    #expect(((settings["sandbox"] as? [String: Any])?["allowUnsandboxedCommands"] as? Bool) == false)
    // the supervisor's own read says the switch is on: a spec that came from the switch being off is refused
    let off = try WorkerSpec.build(fenceInputs(f))
    #expect(throws: WorkerSpec.BuildError.sandboxMissing) { try off.validate(osSandbox: p) }
    // and one whose block was loosened is refused
    var loose = settings
    var sb = try #require(settings["sandbox"] as? [String: Any])
    sb["failIfUnavailable"] = false
    loose["sandbox"] = sb
    var tampered = spec
    tampered.settingsJSON = sbxJSON(loose)
    #expect(throws: WorkerSpec.BuildError.sandboxMissing) { try tampered.validate(osSandbox: p) }
    // the switch off: no sandbox key at all
    #expect(jsonObject(off.settingsJSON)?["sandbox"] == nil)
    try spec.validate(osSandbox: p)
  }
}
