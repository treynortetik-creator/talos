import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

/// #1393: the background helper's install asked again (Start again, "Replace the old background helper") and the note after a replace.
/// The host's `resolve` and `run` are scripted: never the real talos-app, never the owner's live com.talos.supervise.
@Suite("Background helper install, asked again", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct SuperviseHelperRetryGuiTests {
  static let refusal = "The old background helper would not stop, so the app did not replace it."

  /// What the scripted install answers, and every call it saw. Reads and writes are locked: `run` is called off the main thread.
  final class Script: @unchecked Sendable {
    private let lock = NSLock()
    private var _calls: [[String]] = []
    private var _fail: String?
    private var _stdout = ""
    private var _hold = false
    private var _running = false
    var calls: [[String]] { lock.withLock { _calls } }
    var installs: Int { calls.filter { $0.contains("install") }.count }
    /// While held, an install does not answer (it has been recorded in `calls`).
    func hold(_ on: Bool) { lock.withLock { _hold = on } }
    /// The helper reads as loaded with a process (launchctl print), or not loaded.
    func loaded(_ on: Bool) { lock.withLock { _running = on } }
    func answer(fail: String? = nil, stdout: String = "") { lock.withLock { _fail = fail; _stdout = stdout } }
    func take(_ argv: [String]) -> RunResult {
      lock.lock()
      _calls.append(argv)
      let held = _hold && argv.contains("install")
      lock.unlock()
      while held && lock.withLock({ _hold }) { Thread.sleep(forTimeInterval: 0.01) }
      lock.lock()
      defer { lock.unlock() }
      if argv.first == "/bin/launchctl" {
        if _running { return RunResult(status: 0, stdout: Data("state = running\n\tpid = 4321\n".utf8), stderr: Data(), timedOut: false) }
        return RunResult(status: 113, stdout: Data(), stderr: Data(), timedOut: false)
      }
      if let f = _fail { return RunResult(status: 1, stdout: Data(), stderr: Data(f.utf8), timedOut: false) }
      return RunResult(status: 0, stdout: Data(_stdout.utf8), stderr: Data(), timedOut: false)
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

  @Test func aRefusedFirstAskThenARetryThatGoesThroughLeavesNoProblem() async throws {
    let script = Script()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.answer(fail: Self.refusal)
    host.turnOn(config: cfg, home: home)
    #expect(await waitFor { !host.lastProblem.isEmpty }, "the first ask was refused")
    #expect(host.lastProblem == Self.refusal)
    #expect(SuperviseAgent.offersReplace(problem: host.lastProblem))
    // the conflict is gone: the same app session asks again
    script.answer()
    let problem = await host.retryInstall(config: cfg, home: home)
    #expect(problem == "")
    #expect(host.lastProblem == "", "the old refusal must not outlive the conflict")
    #expect(script.installs == 2)
  }

  @Test func aRetryThatIsRefusedAgainKeepsTheNewRefusal() async throws {
    let script = Script()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.answer(fail: Self.refusal)
    let problem = await host.retryInstall(config: cfg, home: home)
    #expect(problem == Self.refusal && host.lastProblem == Self.refusal)
  }

  @Test func turnOnTwiceForOneHomeAsksTheInstallOnce() async throws {
    let script = Script()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    host.turnOn(config: cfg, home: home)
    host.turnOn(config: cfg, home: home)
    #expect(await waitFor { script.installs >= 1 })
    try? await Task.sleep(nanoseconds: 300_000_000)
    #expect(script.installs == 1, "turnOn is once per home: \(script.calls)")
  }

  @Test func anInstallThatReplacedAnOlderHelperSetsTheNoticeAndOneWithoutDoesNot() async throws {
    let script = Script()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.answer(stdout: "installed com.talos.supervise")
    await host.retryInstall(config: cfg, home: home)
    #expect(host.notice == "")
    script.answer(stdout: SuperviseAgent.replacedLine + "\ninstalled com.talos.supervise")
    await host.retryInstall(config: cfg, home: home)
    #expect(host.notice == "Replaced an older Talos background helper; the old setup was saved.")
    #expect(host.lastProblem == "", "a notice only: setup goes on")
    // a later install without the line does not take the note away; the owner does
    script.answer(stdout: "installed com.talos.supervise")
    await host.retryInstall(config: cfg, home: home)
    #expect(host.notice != "")
    host.dismissNotice()
    #expect(host.notice == "")
  }

  // MARK: #1393 R1-2: one install at a time

  @Test func aSecondAskDuringARunningInstallWaitsForItAndSharesItsResultAndNotice() async throws {
    let script = Script()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.answer(stdout: SuperviseAgent.replacedLine + "\ninstalled")
    script.hold(true)
    let first = Task { await host.retryInstall(config: cfg, home: home) }
    #expect(await waitFor { script.installs == 1 }, "the first install never started")
    let second = Task { await host.retryInstall(config: cfg, home: home) }
    let poll = Task { host.turnOn(config: cfg, home: home + "-b") }  // a launch-style ask for another home joins it too
    try? await Task.sleep(nanoseconds: 300_000_000)
    #expect(script.installs == 1, "no second install while the first runs: \(script.calls)")
    script.hold(false)
    let (a, b) = (await first.value, await second.value)
    await poll.value
    #expect(a == "" && b == "", "both get the first install's result")
    #expect(host.notice == SuperviseAgent.replacedLine, "the first install's notice is kept")
    try? await Task.sleep(nanoseconds: 300_000_000)
    #expect(script.installs == 1, "still one: \(script.calls)")
    // the guard is released at the end: the next ask runs its own install
    _ = await host.retryInstall(config: cfg, home: home)
    #expect(script.installs == 2)
  }

  @Test func aRefusalOfTheRunningInstallIsWhatTheJoinedAskGets() async throws {
    let script = Script()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.answer(fail: Self.refusal)
    script.hold(true)
    let first = Task { await host.retryInstall(config: cfg, home: home) }
    #expect(await waitFor { script.installs == 1 })
    let second = Task { await host.retryInstall(config: cfg, home: home) }
    try? await Task.sleep(nanoseconds: 200_000_000)
    script.hold(false)
    let (a, b) = (await first.value, await second.value)
    #expect(a == Self.refusal && b == Self.refusal)
    #expect(script.installs == 1 && host.lastProblem == Self.refusal)
  }

  // MARK: #1393: setup's start asks the install only when it must (R1-4), and carries the press through it (R1-3)

  @Test func startAfterHelperAsksTheInstallWhenTheHelperIsNotRunningOrHasAProblemAndNotOtherwise() async throws {
    let script = Script()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    var asks = 0
    // not loaded
    script.loaded(false)
    _ = await host.retryInstall(config: cfg, home: home)
    _ = await host.startAfterHelper(retry: { asks += 1 }, start: { _ in 0 })
    #expect(asks == 1, "a helper that is not running is asked again")
    // running, no problem on file
    script.loaded(true)
    _ = await host.retryInstall(config: cfg, home: home)
    #expect(host.state == .running(pid: 4321) && host.lastProblem == "")
    _ = await host.startAfterHelper(retry: { asks += 1 }, start: { _ in 0 })
    #expect(asks == 1, "a running helper with nothing wrong is not asked")
    // running with a problem on file
    script.answer(fail: Self.refusal)
    _ = await host.retryInstall(config: cfg, home: home)
    #expect(host.lastProblem == Self.refusal)
    _ = await host.startAfterHelper(retry: { asks += 1 }, start: { _ in 0 })
    #expect(asks == 2, "a problem on file is asked again")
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

  @Test func aPressedStartAgainStillRunsAsTheOwnerWhenTheInstallTakesLongerThanTheProofLives() async throws {
    let script = Script(), starts = Starts(), clock = Clock()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.loaded(false)  // needsReinstall is true
    try armPress(clock, starts: starts, script: script)
    var asked = 0
    await host.startAfterHelper(
      retry: {
        asked += 1
        clock.set(100 + 30)  // the install took 30 s: far past OwnerPress.maxProofAge
      },
      start: { carry in await startOnce(cfg, home, starts, carry: carry) })
    #expect(asked == 1)
    #expect(starts.ownerStarts == 1 && starts.plainStarts == 0, "the start ran as the owner (pty): owner \(starts.ownerStarts), plain \(starts.plainStarts)")
    #expect(host.ownerPress == nil && !host.carriedPress, "spent")
  }

  @Test func theCarriedPressIsOneStartOnlyAndNothingLeftAfterwards() async throws {
    let script = Script(), starts = Starts(), clock = Clock()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.loaded(false)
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
    script.loaded(false)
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

  // MARK: #1393 R2-1: the carried press is for this start's own begin and nothing else

  @Test func aStartThatNeverBeginsLeavesNoPressForAnotherAsk() async throws {
    let script = Script(), starts = Starts(), clock = Clock()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.loaded(false)
    try armPress(clock, starts: starts, script: script)
    await host.startAfterHelper(
      retry: {},
      start: { _ in
        // Main is already up: the wait never calls begin. Meanwhile the Settings path asks, with no fresh press of its own.
        #expect(!host.carriedPress)
        await startOnce(cfg, home, starts)
      })
    #expect(starts.ownerStarts == 0 && starts.plainStarts == 1, "a plain start, not owner-pty: owner \(starts.ownerStarts), plain \(starts.plainStarts)")
    #expect(!host.carriedPress)
  }

  @Test func aBeginThatAsksNothingDoesNotLeaveThePressForALaterAsk() async throws {
    let script = Script(), starts = Starts(), clock = Clock()
    let (cfg, home) = try setUp(script)
    let host = SuperviseAgentHost.shared
    script.loaded(false)
    try armPress(clock, starts: starts, script: script)
    await host.startAfterHelper(
      retry: {},
      start: { carry in
        // Main not on the SDK: begin runs the app's own start and sends no helper ask
        #expect(carry.begin { true })
        #expect(!host.carriedPress, "down again once begin returns")
        await startOnce(cfg, home, starts)
      })
    #expect(starts.ownerStarts == 0 && starts.plainStarts == 1, "owner \(starts.ownerStarts), plain \(starts.plainStarts)")
  }
}
