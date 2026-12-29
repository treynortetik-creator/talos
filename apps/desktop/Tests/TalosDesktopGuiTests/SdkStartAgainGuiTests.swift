import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

/// #1432: on a Mac whose Main runs on the SDK the app's own start launches nothing, so Start again (and the setup wait's start request)
/// used to reach nobody. It now sends `talos-app supervise start` through the helper host's seams, the way #1467's stop does. The host's
/// `resolve` and `run` are recorders: never the real talos-app, never the owner's live com.talos.supervise.
@Suite("Start again on the SDK", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct SdkStartAgainGuiTests {
  static let startCall = ["/home/alex/bin/talos-app", "supervise", "start"]

  func model(helperPhase: String? = nil, calls: Calls) throws -> SupervisorController {
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    let m = SupervisorController(store: MemoryStore(), socket: guiTestSocket)
    try FileManager.default.createDirectory(atPath: (SupervisorController.configPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try Data(#"{"v":1,"main":{"runtime":"sdk"}}"#.utf8).write(to: URL(fileURLWithPath: SupervisorController.configPath))
    try FileManager.default.createDirectory(atPath: m.workersHome, withIntermediateDirectories: true)
    let statusPath = m.workersHome + "/" + SdkMainStop.statusFile
    try? FileManager.default.removeItem(atPath: statusPath)
    if let helperPhase { try Data(#"{"v":1,"phase":"\#(helperPhase)"}"#.utf8).write(to: URL(fileURLWithPath: statusPath)) }
    let livePath = m.workersHome + "/" + MainSdkLive.file
    try? FileManager.default.removeItem(atPath: livePath)
    SuperviseAgentHost.shared.resolve = { _ in TalosAppCLI.Resolved(command: ["/home/alex/bin/talos-app"], env: [:]) }
    SuperviseAgentHost.shared.run = { argv, _, _ in
      calls.add(argv)
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    return m
  }

  // #1487: a real press runs the start under a pty (the CLI then takes it for the owner at a terminal); no press, no pty
  final class PtyCalls: @unchecked Sendable {
    private let lock = NSLock()
    private var runs: [(argv: [String], env: [String: String])] = []
    func add(_ a: [String], _ e: [String: String]?) { lock.withLock { runs.append((a, e ?? [:])) } }
    var list: [(argv: [String], env: [String: String])] { lock.withLock { runs } }
  }

  /// A proof minted at `at` on a clock the test holds at `clockNow`; nothing here reads a real event.
  func press(minted at: Double = 100, clockNow: Double = 100) throws {
    let host = SuperviseAgentHost.shared
    host.pressClock = { clockNow }
    host.ownerPress = try #require(
      OwnerPress.mint(
        kind: .leftMouseUp, age: 0.1, sourcePid: 0, sourceStateId: PopupClickCheck.hidSystemStateId, eventWindow: 0, place: .statusMenu, now: at))
  }

  func ptyRecorder(_ calls: PtyCalls) {
    SuperviseAgentHost.shared.ownerRun = { argv, env, _ in
      calls.add(argv, env)
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    SuperviseAgentHost.shared.resolve = { _ in
      TalosAppCLI.Resolved(
        command: ["/home/alex/bin/talos-app"],
        env: ["PATH": "/usr/bin", "CLAUDECODE": "1", "TALOS_APP_WORKER_THREAD": "t1", "TALOS_SESSION_ROLE": "worker"])
    }
  }

  @Test func aRealPressRunsTheStartUnderAPtyWithTheSessionMarkersGone() async throws {
    let calls = Calls(), pty = PtyCalls()
    let m = try model(calls: calls)
    ptyRecorder(pty)
    try press()
    #expect(m.beginSession(m))
    #expect(await waitFor { !pty.list.isEmpty }, "the start never went through the pty runner")
    let run = try #require(pty.list.first)
    #expect(run.argv == Self.startCall)
    for name in OwnerPress.sessionVariables { #expect(run.env[name] == nil, "\(name) reached the child") }
    #expect(run.env["PATH"] == "/usr/bin")
    #expect(!calls.list.contains(Self.startCall), "not also through the plain runner")
    #expect(SuperviseAgentHost.shared.ownerPress == nil, "one press, one start")
  }

  @Test func aPressWithNoEventInTheActionMintsNothing() async throws {
    let calls = Calls(), pty = PtyCalls()
    let m = try model(helperPhase: "stopped", calls: calls)
    ptyRecorder(pty)
    SuperviseAgentHost.shared.notePress(nil, site: .statusMenu)
    #expect(SuperviseAgentHost.shared.ownerPress == nil)
    SignInAction.wire(model: m)
    PairingController.shared.startAgent?(false)  // the pairing window's Start Talos
    #expect(await waitFor { calls.list.contains(Self.startCall) })
    m.restartFromPress(site: .statusMenu)  // a test has no current event: fail closed, the plain runner
    #expect(await waitFor { calls.list.filter { $0 == Self.startCall }.count == 2 })
    #expect(pty.list.isEmpty)
  }
}
