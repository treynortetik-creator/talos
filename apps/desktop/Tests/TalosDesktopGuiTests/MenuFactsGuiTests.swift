import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop

/// What the app knows, as the menu's status line reads it, through a real controller. The harm to catch: a broken or signed-out
/// agent that reads "Talos is working".
@MainActor
@Suite("Menu status from the app", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
struct MenuFactsGuiTests {
  func scratchModel() throws -> SupervisorController {
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    return SupervisorController(store: MemoryStore(), socket: guiTestSocket)
  }

  func line(_ edit: (SupervisorController) -> Void) throws -> String {
    _ = NSApplication.shared
    let m = try scratchModel()
    defer { try? FileManager.default.removeItem(atPath: SupervisorController.configPath) }
    #expect(m.importCommand("claude --one") == nil)
    m.status.phase = .running
    m.status.mainRuntime = .cli
    m.threadFacts = { _ in ([:], []) }
    edit(m)
    let facts = m.menuFacts(web: WebController(), status: StatusCoordinator.shared, helper: SuperviseAgentHost.shared)
    return StatusMenuModel.status(facts).line
  }

  @Test func aBrokenAgentNeverReadsWorking() throws {
    #expect(try line { $0.status.phase = .stopped(.crashLoop) } == "Your agent has stopped")
    #expect(try line { $0.status.phase = .stopped(.user) } == "Your agent is off")
    #expect(try line { $0.status.needsYou = .stuck } == "Your agent isn't answering")
    #expect(try line { $0.status.needsYou = .dialog(Supervisor.signInLabel) } == "Your agent is signed out of Claude")
    #expect(try line { $0.status.needsYou = .dialog(DialogMatcher.Screen.loginExpired.label) } == "Your agent is signed out of Claude")
    #expect(try line { $0.status.needsYou = .confirmColdStart } == "Your agent needs you on this Mac")
    #expect(try line { $0.threadFacts = { _ in (["t_one": WorkerNotice.signInKind], []) } } == "Your agent is signed out of Claude")
  }

  /// The same line with the agent on the SDK, where it comes from the background helper's status file and no pane.
  @Test func anSdkAgentIsReadFromTheHelpersFile() throws {
    func sdkLine(_ json: String) throws -> String {
      var file = ""
      defer { if !file.isEmpty { try? FileManager.default.removeItem(atPath: file) } }  // the scratch home outlives a test
      return try line { m in
        guard m.workersHome.hasPrefix(TmuxWorld.root) else {
          Issue.record("refusing to write outside the scratch world")
          return
        }
        file = m.workersHome + "/" + SdkMainStop.statusFile
        try? FileManager.default.createDirectory(atPath: m.workersHome, withIntermediateDirectories: true)
        #expect(FileManager.default.createFile(atPath: file, contents: Data(json.utf8)))
        m.status.phase = .idle
        m.status.mainRuntime = .sdk
      }
    }
    #expect(try sdkLine(#"{"phase":"blocked"}"#) == "Your agent isn't answering")
    #expect(try sdkLine(#"{"phase":"running","needsYou":{"kind":"dialog","dialog":"login"}}"#) == "Your agent is signed out of Claude")
  }

  /// Talos has just opened and has not settled on the SDK yet (up to 18 s after a Mac restart): the settings name the SDK, so an agent
  /// that is coming back never reads as off with a Start, and one that was stopped does.
  @Test func anAgentComingBackAtLaunchIsNotOff() throws {
    func opened(_ json: String) throws -> String {
      var file = ""
      defer { if !file.isEmpty { try? FileManager.default.removeItem(atPath: file) } }
      return try line { m in
        guard m.workersHome.hasPrefix(TmuxWorld.root), SupervisorController.configPath.hasPrefix(TmuxWorld.root) else {
          Issue.record("refusing to write outside the scratch world")
          return
        }
        file = m.workersHome + "/" + SdkMainStop.statusFile
        try? FileManager.default.createDirectory(atPath: m.workersHome, withIntermediateDirectories: true)
        #expect(FileManager.default.createFile(atPath: file, contents: Data(json.utf8)))
        let saved = FileManager.default.contents(atPath: SupervisorController.configPath).flatMap { try? JSONSerialization.jsonObject(with: $0) }
        var config = saved as? [String: Any] ?? [:]
        config["main"] = ["runtime": "sdk"]
        #expect((try? JSONSerialization.data(withJSONObject: config).write(to: URL(fileURLWithPath: SupervisorController.configPath))) != nil)
        #expect(m.mainOnSdkNow)
        m.status.phase = .idle  // and the runtime still reads as a pane's
      }
    }
    #expect(try opened(#"{"phase":"running"}"#) == "Talos is starting your agent\u{2026}")
    #expect(try opened(#"{"phase":"stopped","stopReason":"user"}"#) == "Your agent is off")
  }
}
