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

  @Test func theAllowRulesAreForAnApprovedScopeOnly() throws {
    let d = try Self.home(approved: ["trip"])
    defer { try? FileManager.default.removeItem(atPath: d) }
    #expect(NyxEntry.allowRules(talosHome: d, scope: "trip") == NyxEntry.allow)
    #expect(NyxEntry.allowRules(talosHome: d, scope: "garden") == [])
    #expect(NyxEntry.allowRules(talosHome: d, scope: "toString") == [])
    try Self.approve(d, [])
    #expect(NyxEntry.allowRules(talosHome: d, scope: "trip") == [])
  }
}
