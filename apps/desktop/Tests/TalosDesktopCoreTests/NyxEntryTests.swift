import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The `talos-nyx` entry, its allow and deny words, and what a session start shows of Nyx: the Mac's twin of
/// apps/bridge/src/nyx-agents/entry.ts (tests: nyx-agents-launch.test.ts and nyx-agents.test.ts).
@Suite("Nyx on agents: the entry")
struct NyxEntryTests {
  /// Under a real folder (`/home` is a mount point on a Mac, so a made-up `/home/alex` would not resolve the way a clone's path does).
  static let root = ((try? TestTemp.real(TestTemp.base)) ?? TestTemp.base) + "/talos-nyx-clone-\(UUID().uuidString.prefix(8))/alex"
  static let bun = root + "/bin/bun"
  static let bridge = root + "/talos/apps/bridge"
  static let trusted = OsSandbox.TrustedBridge(bun: bun, bridgeDir: bridge)

  /// A made-up Talos home with a saved address and the given approvals (`agent: at`).
  static func home(url: String? = "https://nyx.example.com/", approved: [String] = []) throws -> String {
    let d = (TestTemp.base as NSString).appendingPathComponent("talos-nyx-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    if let url { try #"{"memory":{"nyx_url":"\#(url)"}}"#.write(toFile: d + "/config.json", atomically: true, encoding: .utf8) }
    try approve(d, approved)
    return d
  }

  static func approve(_ home: String, _ agents: [String]) throws {
    let body = agents.map { "\"\($0)\":{\"at\":1}" }.joined(separator: ",")
    try "{\(body)}".write(toFile: home + "/nyx-agents.json", atomically: true, encoding: .utf8)
  }

  static func build(_ home: String, agent: String = "trip", locked: Bool = false, trusted: OsSandbox.TrustedBridge? = trusted, writable: [String]? = []) -> [String: Any]? {
    NyxEntry.build(
      talosHome: home, agent: agent, lock: locked ? (launcher: home + "/guards/mcp-launch.sh", cwd: "/") : nil, trusted: trusted, writable: writable)
  }

  @Test func theConstantsAreTheBridgesWords() {
    #expect(NyxEntry.server == "talos-nyx")
    #expect(NyxEntry.deny == "mcp__talos-nyx__*")
    #expect(NyxEntry.allow == ["mcp__talos-nyx__nyx_search", "mcp__talos-nyx__nyx_open"])
    #expect(NyxEntry.mainFile == "nyx-main.json")
  }

  @Test func anApprovedAgentGetsTheEntryUnlockedWithNoTokenEnvOrCwd() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    let e = try #require(Self.build(d))
    #expect(Set(e.keys) == ["type", "url", "headersHelper"])
    #expect(e["type"] as? String == "http")
    #expect(e["url"] as? String == "https://nyx.example.com/mcp")
    #expect(
      e["headersHelper"] as? String
        == "\(Self.bun) --no-env-file --config=\(Self.bridge)/bunfig.toml \(Self.bridge)/src/nyx-agents/header-helper.ts --home \(d) --agent trip")
    let text = String(decoding: try JSONSerialization.data(withJSONObject: e), as: UTF8.self)
    #expect(text.range(of: "Bearer|token", options: [.regularExpression, .caseInsensitive]) == nil)
  }

  @Test func aLockedEntryRunsTheHelperThroughTheLauncher() throws {
    let d = try Self.home(approved: ["main"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    let e = try #require(Self.build(d, agent: "main", locked: true))
    let words = try #require(e["headersHelper"] as? String)
    #expect(words.hasPrefix("\(d)/guards/mcp-launch.sh / -- \(Self.bun) --no-env-file "), "\(words)")
    #expect(words.hasSuffix("--agent main"))
  }

  @Test func noEntryUnlessAnApprovedAgentAndASavedAddress() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    #expect(Self.build(d, agent: "garden") == nil)
    let none = try Self.home(url: nil, approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: none) }
    #expect(Self.build(none) == nil)
    let bad = try Self.home(url: "not a url", approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: bad) }
    #expect(Self.build(bad) == nil)
    #expect(Self.build(d, trusted: nil) == nil)
  }

  @Test func aWordAShellWouldReadGivesNoEntry() throws {
    let d = try Self.home(approved: ["my trip", "a;b", "ok"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    #expect(Self.build(d, agent: "a;b") == nil)
    #expect(Self.build(d, agent: "it's") == nil)
    #expect(Self.build(d, agent: "ok") != nil)
    let marked = OsSandbox.TrustedBridge(bun: Self.root + "/my;bin/bun", bridgeDir: Self.bridge)
    #expect(Self.build(d, agent: "ok", trusted: marked) == nil)
    #expect(NyxEntry.problem(trusted: marked, writable: [])?.contains("bun path has a character a shell reads (\";\")") == true)
    let dollar = OsSandbox.TrustedBridge(bun: Self.bun, bridgeDir: "/opt/a b$/bridge")
    #expect(NyxEntry.problem(trusted: dollar, writable: [])?.contains("bunfig path") == true)
  }

  @Test func aSpaceInAPathIsQuotedAndReadsBackAsTheSameWords() throws {
    let spaced = OsSandbox.TrustedBridge(bun: "/opt/Talos Apps/bin/bun", bridgeDir: "/opt/Talos Apps/apps/bridge")
    let d = try Self.home(approved: ["trip", "my trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    let e = try #require(Self.build(d, trusted: spaced))
    #expect(
      e["headersHelper"] as? String
        == "'/opt/Talos Apps/bin/bun' --no-env-file '--config=/opt/Talos Apps/apps/bridge/bunfig.toml' "
        + "'/opt/Talos Apps/apps/bridge/src/nyx-agents/header-helper.ts' --home \(d) --agent trip")
    #expect(NyxEntry.problem(trusted: spaced, writable: []) == nil)
    let named = try #require(Self.build(d, agent: "my trip"))
    #expect((named["headersHelper"] as? String)?.hasSuffix(" --agent 'my trip'") == true)
  }

  @Test func aTalosHomeWithASpaceIsQuoted() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    let spacedHome = d + "/Talos Home"
    try FileManager.default.createDirectory(atPath: spacedHome, withIntermediateDirectories: true)
    for f in ["config.json", "nyx-agents.json"] { try FileManager.default.copyItem(atPath: d + "/" + f, toPath: spacedHome + "/" + f) }
    let words = try #require(Self.build(spacedHome)?["headersHelper"] as? String)
    #expect(words.hasSuffix(" --home '\(spacedHome)' --agent trip"), "\(words)")
    #expect(ShellLine.split(words).map { Array($0.suffix(4)) } == ["--home", spacedHome, "--agent", "trip"])
  }

  /// `problem` is nil exactly when `build` can write the line: over the shared table's cases (a Talos home, an agent name, the lock's launcher and folder).
  @Test func theProblemLineAndTheEntryAgreeOnEveryWordTheEntryQuotes() throws {
    let spaced = OsSandbox.TrustedBridge(bun: "/opt/Talos Apps/bin/bun", bridgeDir: "/opt/Talos Apps/apps/bridge")
    for c in try ShellLineTests.table().entries {
      let root = (TestTemp.base as NSString).appendingPathComponent("talos-nyx-\(UUID().uuidString.prefix(8))")
      defer { try? FileManager.default.removeItem(atPath: root) }
      let home = root + c.home
      try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
      try #"{"memory":{"nyx_url":"https://nyx.example.com/"}}"#.write(toFile: home + "/config.json", atomically: true, encoding: .utf8)
      try Self.approve(home, [c.agent])
      let lock = c.launcher.flatMap { l in c.cwd.map { (launcher: l, cwd: $0) } }
      let entry = NyxEntry.build(talosHome: home, agent: c.agent, lock: lock, trusted: spaced, writable: [])
      let problem = NyxEntry.problem(trusted: spaced, writable: [], talosHome: home, agent: c.agent, lock: lock)
      #expect((entry != nil) == c.ok, "\(c.what): entry")
      #expect((problem == nil) == c.ok, "\(c.what): problem \(problem ?? "nil")")
      if !c.ok { #expect(problem?.contains("has a character a shell reads") == true, "\(c.what)") }
      if let words = entry?["headersHelper"] as? String { #expect(ShellLine.split(words)?.contains(home) == true, "\(c.what)") }
    }
  }

  @Test func aBunInTempOrAFileInAWritableFolderGivesNoEntry() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    #expect(Self.build(d) != nil)
    #expect(Self.build(d, trusted: .init(bun: Self.bun, bridgeDir: Self.bridge, bunInTemp: true)) == nil)
    #expect(Self.build(d, writable: [Self.bridge]) == nil)
    #expect(Self.build(d, writable: [Self.root + "/bin"]) == nil)
    #expect(Self.build(d, writable: [Self.bridge + "/src/nyx-agents"]) == nil)
    #expect(Self.build(d, writable: [Self.root + "/other"]) != nil)
  }

  @Test func theProblemIsWorded() {
    #expect(NyxEntry.problem(trusted: nil, writable: []) != nil)
    #expect(NyxEntry.problem(trusted: .init(bun: Self.bun, bridgeDir: Self.bridge, bunInTemp: true), writable: []) != nil)
    #expect(NyxEntry.problem(trusted: Self.trusted, writable: [Self.bridge])?.contains("helper") == true)
    #expect(NyxEntry.problem(trusted: Self.trusted, writable: [Self.root + "/bin"])?.contains("bun") == true)
    #expect(NyxEntry.problem(trusted: Self.trusted, writable: []) == nil)
  }

  @Test func withNoWritableListTheSharedTempFoldersCount() throws {
    // the fixture clone sits in a temp folder, so the default list refuses it; one in an installed place is fine
    #expect(NyxEntry.problem(trusted: Self.trusted, writable: nil) != nil)
    let installed = OsSandbox.TrustedBridge(bun: "/usr/local/bin/bun", bridgeDir: "/Applications/Talos/apps/bridge")
    #expect(NyxEntry.problem(trusted: installed, writable: nil) == nil)
  }

  @Test func theMainFileHoldsOnlyTheEntryInTheBridgesKeyOrder() throws {
    let d = try Self.home(approved: ["main"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    let e = try #require(Self.build(d, agent: "main"))
    let text = NyxEntry.mainFileText(e)
    #expect(
      text
        == "{\"mcpServers\":{\"talos-nyx\":{\"type\":\"http\",\"url\":\"https://nyx.example.com/mcp\",\"headersHelper\":\"\(e["headersHelper"] as! String)\"}}}")
  }

  @Test func theAllowRulesAreForAnApprovedScopeOnly() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    #expect(NyxEntry.allowRules(talosHome: d, scope: "trip") == NyxEntry.allow)
    #expect(NyxEntry.allowRules(talosHome: d, scope: "garden") == [])
    #expect(NyxEntry.allowRules(talosHome: d, scope: "toString") == [])
    try Self.approve(d, [])
    #expect(NyxEntry.allowRules(talosHome: d, scope: "trip") == [])
  }

  // MARK: what a start shows

  func init_(_ servers: [[String: Any]], tools: [String] = []) -> [String: Any] {
    ["type": "system", "subtype": "init", "mcp_servers": servers, "tools": tools]
  }

  @Test func connectedWithTheSearchToolIsOn() {
    let s = NyxEntry.readback(
      init_([["name": "talos-nyx", "status": "connected"]], tools: ["Read", "mcp__talos-nyx__nyx_search", "mcp__talos-nyx__nyx_open", "mcp__other__x"]))
    #expect(s == .init(state: "on", tools: ["nyx_search", "nyx_open"]))
  }

  @Test func connectedWithoutTheSearchToolIsFailed() {
    let s = NyxEntry.readback(init_([["name": "talos-nyx", "status": "connected"]], tools: ["mcp__talos-nyx__nyx_open"]))
    #expect(s == .init(state: "failed", why: "Nyx was not connected when the session started."))
  }

  @Test func pendingIsAddedNotVerified() {
    let s = NyxEntry.readback(init_([["name": "talos-nyx", "status": "pending"]]))
    #expect(s == .init(state: "pending", why: "Added, not verified: the session was still connecting to Nyx."))
  }

  @Test func failedNeedsAuthMissingAndOddStatusAreFailedWithTheirWords() {
    func why(_ status: Any?) -> String? {
      var m: [String: Any] = ["name": "talos-nyx"]
      if let status { m["status"] = status }
      let s = NyxEntry.readback(init_([m]))
      return s.state == "failed" ? s.why : "not failed"
    }
    #expect(why("failed") == "The session could not connect to Nyx.")
    #expect(why("needs-auth") == "Nyx did not accept the sign-in.")
    #expect(why("disabled") == "Nyx was not connected when the session started.")
    #expect(why(nil) == "Nyx was not connected when the session started.")
    #expect(why(7) == "Nyx was not connected when the session started.")
    #expect(NyxEntry.readback(init_([["name": "other", "status": "connected"]])) == .init(state: "failed", why: "The session started without Nyx."))
    #expect(NyxEntry.readback(["type": "system"]) == .init(state: "failed", why: "The session started without Nyx."))
  }

  func seen(_ d: String) -> [String: Any] {
    (FileManager.default.contents(atPath: d + "/nyx-agents-seen.json").flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
  }

  @Test func anApprovedAgentsStartIsRecordedAtMode0600AndAnotherKept() throws {
    let d = try Self.home(approved: ["trip", "main"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    NyxEntry.noteInit(talosHome: d, agent: "main", init: init_([["name": "talos-nyx", "status": "pending"]]))
    NyxEntry.noteInit(
      talosHome: d, agent: "trip", init: init_([["name": "talos-nyx", "status": "connected"]], tools: ["mcp__talos-nyx__nyx_search"]))
    let all = seen(d)
    #expect((all["trip"] as? [String: Any])?["state"] as? String == "on")
    #expect((all["trip"] as? [String: Any])?["tools"] as? [String] == ["nyx_search"])
    #expect((all["main"] as? [String: Any])?["state"] as? String == "pending")
    var st = stat()
    #expect(stat(d + "/nyx-agents-seen.json", &st) == 0 && (st.st_mode & 0o777) == 0o600)
  }

  @Test func anUnapprovedAgentsStartIsNotRecorded() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    NyxEntry.noteInit(talosHome: d, agent: "garden", init: init_([["name": "talos-nyx", "status": "connected"]], tools: ["mcp__talos-nyx__nyx_search"]))
    #expect(!FileManager.default.fileExists(atPath: d + "/nyx-agents-seen.json"))
  }

  @Test func onlyASystemInitMessageIsRead() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    NyxEntry.noteInit(talosHome: d, agent: "trip", init: ["type": "assistant"])
    NyxEntry.noteInit(talosHome: d, agent: "trip", init: ["type": "system", "subtype": "status"])
    #expect(!FileManager.default.fileExists(atPath: d + "/nyx-agents-seen.json"))
  }

  @Test func aStartNeverThrowsWhenTheFileCannotBeWritten() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    // a folder where the file goes: the write fails and the start goes on
    try FileManager.default.createDirectory(atPath: d + "/nyx-agents-seen.json/x", withIntermediateDirectories: true)
    NyxEntry.noteInit(talosHome: d, agent: "trip", init: init_([["name": "talos-nyx", "status": "connected"]], tools: ["mcp__talos-nyx__nyx_search"]))
  }
}
