import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

/// #1393: the background helper's install asked again (Start again, "Fix it").
/// The host's `resolve` and `run` are scripted: never the real talos-app, never the owner's live com.talos.supervise.
@Suite("Background helper install, asked again", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct SuperviseHelperRetryGuiTests {
  final class Script: Sendable {
    func take(_ argv: [String]) -> RunResult {
      RunResult(status: argv.first == "/bin/launchctl" ? 113 : 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
  }

  func setUp(_ script: Script) throws -> (DesktopConfig, String) {
    let home = TmuxWorld.root + "/helper-retry-home"
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true)
    SuperviseAgentHost.shared.resetForTests()
    SuperviseAgentHost.shared.resolve = { _ in TalosAppCLI.Resolved(command: ["/home/alex/bin/talos-app"], env: [:]) }
    SuperviseAgentHost.shared.run = { argv, _, _ in script.take(argv) }
    let cfg = DesktopConfig(
      v: 1, agentDir: TmuxWorld.root + "/agent", claudePath: "auto", args: [], env: [:], session: .init(id: nil, previousIds: []),
      autoRestart: true, autoConfirmRestart: false, startSessionOnLaunch: true, openTerminalOnDialog: false, relayUrl: "")
    return (cfg, home)
  }

  func waitFor(_ what: () -> Bool) async -> Bool {
    for _ in 0..<100 {
      if what() { return true }
      try? await Task.sleep(nanoseconds: 50_000_000)
    }
    return what()
  }

  final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var t = 100.0
    var now: Double { lock.withLock { t } }
    func set(_ v: Double) { lock.withLock { t = v } }
  }

  final class Starts: @unchecked Sendable {
    private let lock = NSLock()
    private var owner = 0, plain = 0
    var ownerStarts: Int { lock.withLock { owner } }
    var plainStarts: Int { lock.withLock { plain } }
    func addOwner() { lock.withLock { owner += 1 } }
    func addPlain() { lock.withLock { plain += 1 } }
  }

  func armPress(_ clock: Clock, minted: Double = 100, starts: Starts, script: Script) throws {
    let host = SuperviseAgentHost.shared
    host.pressClock = { clock.now }
    host.ownerPress = try #require(
      OwnerPress.mint(
        kind: .leftMouseUp, age: 0.1, sourcePid: 0, sourceStateId: PopupClickCheck.hidSystemStateId, eventWindow: 0, place: .statusMenu, now: minted))
    host.ownerRun = { _, _, _ in
      starts.addOwner()
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    host.run = { argv, _, _ in
      if argv.suffix(2) == ["supervise", "start"] { starts.addPlain() }
      return script.take(argv)
    }
  }

  /// One ask for the helper's start; through `carry.begin` when the start's own begin makes it, as setup's wait does.
  func startOnce(_ cfg: DesktopConfig, _ home: String, _ starts: Starts, carry: SuperviseAgentHost.PressCarry? = nil) async {
    let host = SuperviseAgentHost.shared
    if let carry {
      _ = carry.begin {
        host.askToStartSdkMain(config: cfg, home: home) { _, _ in }
        return true
      }
    } else {
      host.askToStartSdkMain(config: cfg, home: home) { _, _ in }
    }
    _ = await waitFor { starts.ownerStarts + starts.plainStarts >= 1 }
  }

  @Test func theCarriedPressIsOneStartOnlyAndNothingLeftAfterwards() async throws {
    let script = Script(), starts = Starts(), clock = Clock()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    try armPress(clock, starts: starts, script: script)
    await host.startAfterHelper(
      retry: { clock.set(140) },
      start: { carry in
        await startOnce(cfg, home, starts, carry: carry)
        host.askToStartSdkMain(config: cfg, home: home) { _, _ in }
        _ = await waitFor { starts.ownerStarts + starts.plainStarts >= 2 }
      })
    #expect(starts.ownerStarts == 1 && starts.plainStarts == 1, "one press, one owner start: \(starts.ownerStarts)/\(starts.plainStarts)")
    // a press never spent by the start does not wait for the next one
    try armPress(clock, minted: 140, starts: starts, script: script)
    await host.startAfterHelper(retry: {}, start: { _ in })
    #expect(!host.carriedPress)
    #expect(host.ownerPress == nil, "taken at the entry; none is left to a later start")
  }

  @Test func aStaleOrMissingPressAtTheStartRunsThePlainWayEvenAfterTheInstall() async throws {
    let script = Script(), starts = Starts(), clock = Clock()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    try armPress(clock, minted: 100, starts: starts, script: script)
    clock.set(102.5)  // the proof was over two seconds old when the start began
    await host.startAfterHelper(retry: {}, start: { carry in await startOnce(cfg, home, starts, carry: carry) })
    #expect(starts.ownerStarts == 0 && starts.plainStarts == 1, "no fresh press: fail closed")
    // no press at all
    let again = Starts()
    try armPress(clock, starts: again, script: script)
    host.ownerPress = nil
    await host.startAfterHelper(retry: {}, start: { carry in await startOnce(cfg, home, again, carry: carry) })
    #expect(again.ownerStarts == 0 && again.plainStarts == 1)
  }
}
