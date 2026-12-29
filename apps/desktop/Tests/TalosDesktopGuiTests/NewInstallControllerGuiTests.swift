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
