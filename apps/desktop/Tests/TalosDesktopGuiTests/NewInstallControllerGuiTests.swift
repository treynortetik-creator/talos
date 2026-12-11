import AppKit
import Foundation
import Testing

@testable import TalosDesktop
@testable import TalosDesktopCore

// #301: the real controller on a scratch HOME. A new install's setup writes sdk_default: true; an upgrade, an Adopt and a setup that
// chose a home with a supervisor.json do not. Runs only with TALOS_GUI_TESTS=1. Nothing starts a session: `beginSession` is a spy.

@MainActor
@Suite("Mac: a new install's setup, through the controller", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct NewInstallControllerGuiTests {
  @MainActor private final class World {
    let model: SupervisorController
    let extra: String

    init(newInstall: Bool?) throws {
      cannotTakeTheKeyboard()
      _ = TmuxWorld.root
      TmuxWorld.hookBundle()
      try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
      try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
      Self.clearSupervisorFile()  // an earlier test's workers wrote one into the scratch home: this install has none
      extra = TmuxWorld.root + "/other-home-\(UUID().uuidString.prefix(8))"
      model =
        newInstall.map { SupervisorController(store: MemoryStore(), socket: guiTestSocket, newInstall: $0) }
        ?? SupervisorController(store: MemoryStore(), socket: guiTestSocket)
      model.beginSession = { _ in false }
    }

    private static func clearSupervisorFile() {
      let home = SupervisorController.talosHome(cfg: .defaults, env: ProcessInfo.processInfo.environment)
      try? FileManager.default.removeItem(atPath: home + "/supervisor.json")
    }

    func close() {
      Self.clearSupervisorFile()
      model.workers?.detach()
      let dir = (SupervisorController.configPath as NSString).deletingLastPathComponent
      chmod(dir, 0o700)
      try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
      try? FileManager.default.removeItem(atPath: extra)
    }

    var file: [String: Any]? {
      guard let d = FileManager.default.contents(atPath: SupervisorController.configPath) else { return nil }
      return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }

    var runtime: MainRuntime? {
      MainRuntimeChoice.read(desktop: FileManager.default.contents(atPath: SupervisorController.configPath), bridgeConfig: nil).runtime
    }
  }

  @Test func aNewInstallsImportWritesTheSwitchAndNoRuntime() throws {
    let w = try World(newInstall: true)
    defer { w.close() }
    #expect(w.model.importCommand("claude --one") == nil)
    let o = try #require(w.file)
    #expect(o["sdk_default"] as? Bool == true, "\(o)")
    #expect((o["main"] as? [String: Any])?["runtime"] == nil)
    #expect(w.runtime == .sdk)
  }

  @Test func theDefaultControllerWritesNoSwitch() throws {
    let w = try World(newInstall: nil)
    defer { w.close() }
    #expect(w.model.importCommand("claude --one") == nil)
    let o = try #require(w.file)
    #expect(o["sdk_default"] == nil, "\(o)")
    #expect(w.runtime == .cli)
  }

  @Test func aLeftoverSupervisorFileInTheChosenHomeStillGetsTheSwitch() throws {
    let w = try World(newInstall: true)
    defer { w.close() }
    try FileManager.default.createDirectory(atPath: w.extra, withIntermediateDirectories: true)
    try Data("{}".utf8).write(to: URL(fileURLWithPath: w.extra + "/supervisor.json"))  // no stamp of this app: an old install's leftover
    #expect(w.model.importCommand("TALOS_APP_HOME=\(w.extra) claude --one") == nil)
    let o = try #require(w.file)
    #expect((o["env"] as? [String: Any])?["TALOS_APP_HOME"] as? String == w.extra, "the import chose that home: \(o)")
    #expect(o["sdk_default"] as? Bool == true, "\(o)")
    #expect(w.runtime == .sdk)
  }

  @Test func aSupervisorFileThisAppStampedKeepsTheRuntime() throws {
    let w = try World(newInstall: true)
    defer { w.close() }
    try FileManager.default.createDirectory(atPath: w.extra, withIntermediateDirectories: true)
    try Data(#"{"setup_by": {"app_version": "0.1.19", "at": "2026-12-10T12:00:00Z"}}"#.utf8).write(to: URL(fileURLWithPath: w.extra + "/supervisor.json"))
    #expect(w.model.importCommand("TALOS_APP_HOME=\(w.extra) claude --one") == nil)
    let o = try #require(w.file)
    #expect(o["sdk_default"] == nil, "\(o)")
    #expect(w.runtime == .cli)
  }

  @Test func adoptNeverWritesTheSwitch() throws {
    let w = try World(newInstall: true)
    defer { w.close() }
    w.model.adopt = AdoptPlan(
      pid: 4242, agentDir: "/home/alex/agent", claudePath: "auto", args: ["--one"], env: [:], sessionId: nil, envReadable: true)
    w.model.continueAdopt()
    let o = try #require(w.file)
    #expect(o["sdk_default"] == nil, "that owner already runs Main in a terminal: \(o)")
    #expect(w.runtime == .cli)
  }

  @Test func aFailedFirstCreateKeepsTheNewInstallForTheRetry() throws {
    let w = try World(newInstall: true)
    defer { w.close() }
    let dir = (SupervisorController.configPath as NSString).deletingLastPathComponent
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    chmod(dir, 0o500)
    #expect(w.model.importCommand("claude --one") != nil, "the file could not be made")
    chmod(dir, 0o700)
    let second = w.model.importCommand("claude --one")
    #expect(second == nil, "\(second ?? "")")
    let o = try #require(w.file, "the retry made the file")
    #expect(o["sdk_default"] as? Bool == true, "the retry is still the new install's first create: \(o.keys.sorted()); audit: \((try? String(contentsOfFile: SupervisorController.auditPath, encoding: .utf8)) ?? "")")
  }
}
