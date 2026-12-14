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
  final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var all: [[String]] = []
    func add(_ a: [String]) { lock.withLock { all.append(a) } }
    var list: [[String]] { lock.withLock { all } }
    /// What the next start answers: the exit status and stderr; the first `failFirst` starts answer "no supervisor is running".
    private var exit: Int32 = 0, err = "", noSupervisorFor = 0
    func answer(status: Int32, stderr: String = "", noSupervisorFirst: Int = 0) { lock.withLock { exit = status; err = stderr; noSupervisorFor = noSupervisorFirst } }
    func reply(to argv: [String]) -> RunResult {
      lock.withLock {
        all.append(argv)
        let starts = all.filter { $0.last == "start" }.count
        if argv.last == "start", starts <= noSupervisorFor {
          return RunResult(status: 1, stdout: Data(), stderr: Data((SuperviseAgent.noSupervisorLine + " (start it with: x)").utf8), timedOut: false)
        }
        return RunResult(status: exit, stdout: Data(), stderr: Data(err.utf8), timedOut: false)
      }
    }
    var starts: Int { lock.withLock { all.filter { $0.last == "start" }.count } }
  }

  static let startCall = ["/home/alex/bin/talos-app", "supervise", "start"]

  func model(sdk: Bool, helperPhase: String? = nil, live: String? = nil, calls: Calls, status: Int32 = 0, stderr: String = "", noSupervisorFirst: Int = 0) throws -> SupervisorController {
    cannotTakeTheKeyboard()
    _ = TmuxWorld.root
    TmuxWorld.hookBundle()
    try #require(SupervisorController.configPath.hasPrefix(TmuxWorld.root), "refusing to build a controller on the real config")
    try? FileManager.default.removeItem(atPath: SupervisorController.configPath)
    let m = SupervisorController(store: MemoryStore(), socket: guiTestSocket)
    if sdk {
      try FileManager.default.createDirectory(atPath: (SupervisorController.configPath as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try Data(#"{"v":1,"main":{"runtime":"sdk"}}"#.utf8).write(to: URL(fileURLWithPath: SupervisorController.configPath))
    }
    try FileManager.default.createDirectory(atPath: m.workersHome, withIntermediateDirectories: true)
    let statusPath = m.workersHome + "/" + SdkMainStop.statusFile
    try? FileManager.default.removeItem(atPath: statusPath)
    if let helperPhase { try Data(#"{"v":1,"phase":"\#(helperPhase)"}"#.utf8).write(to: URL(fileURLWithPath: statusPath)) }
    let livePath = m.workersHome + "/" + MainSdkLive.file
    try? FileManager.default.removeItem(atPath: livePath)
    if let live { try Data(live.utf8).write(to: URL(fileURLWithPath: livePath)) }
    SuperviseAgentHost.shared.resolve = { _ in TalosAppCLI.Resolved(command: ["/home/alex/bin/talos-app"], env: [:]) }
    calls.answer(status: status, stderr: stderr, noSupervisorFirst: noSupervisorFirst)
    SuperviseAgentHost.shared.run = { argv, _, _ in calls.reply(to: argv) }
    SuperviseAgentHost.shared.startRetryGap = 0
    SuperviseAgentHost.shared.startRetryAttempts = 3
    return m
  }

  func waitFor(_ what: () -> Bool) async -> Bool {
    for _ in 0..<80 {
      if what() { return true }
      try? await Task.sleep(nanoseconds: 50_000_000)
    }
    return what()
  }

  // item 1: Start again and the setup wait's start request (both go through `beginSession`)
  @Test func startAgainOnTheSdkAsksTheHelperToStartMain() async throws {
    let calls = Calls()
    let m = try model(sdk: true, calls: calls)
    #expect(m.beginSession(m))
    #expect(await waitFor { calls.list.contains(Self.startCall) }, "the helper was never told to start: \(calls.list)")
    #expect(!calls.list.contains { $0.first == "/bin/launchctl" }, "one way only: the word, not a kickstart as well")
    #expect(calls.list.filter { $0 == Self.startCall }.count == 1)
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
    let m = try model(sdk: true, calls: calls)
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

  @Test func theMenuRestartOfAStoppedMainUsesTheProofToo() async throws {
    let calls = Calls(), pty = PtyCalls()
    let m = try model(sdk: true, helperPhase: "stopped", calls: calls)
    ptyRecorder(pty)
    try press()
    m.restart()
    #expect(await waitFor { !pty.list.isEmpty }, "restart never reached the pty runner")
    #expect(calls.list.isEmpty)
  }

  @Test func withoutAPressTheStartGoesThroughTheRunnerItAlwaysDid() async throws {
    let calls = Calls(), pty = PtyCalls()
    let m = try model(sdk: true, calls: calls)
    ptyRecorder(pty)
    SuperviseAgentHost.shared.resolve = { _ in TalosAppCLI.Resolved(command: ["/home/alex/bin/talos-app"], env: [:]) }
    #expect(m.beginSession(m))
    #expect(await waitFor { calls.list.contains(Self.startCall) })
    #expect(pty.list.isEmpty, "no press: never a pty")
  }

  @Test func aPressWithNoEventInTheActionMintsNothing() async throws {
    let calls = Calls(), pty = PtyCalls()
    let m = try model(sdk: true, helperPhase: "stopped", calls: calls)
    ptyRecorder(pty)
    SuperviseAgentHost.shared.notePress(nil, site: .statusMenu)
    #expect(SuperviseAgentHost.shared.ownerPress == nil)
    m.restartFromPress(site: .statusMenu)  // a test has no current event: fail closed, the plain runner
    #expect(await waitFor { calls.list.contains(Self.startCall) })
    #expect(pty.list.isEmpty)
  }

  @Test func aStaleProofCountsAsNone() async throws {
    let calls = Calls(), pty = PtyCalls()
    let m = try model(sdk: true, calls: calls)
    ptyRecorder(pty)
    try press(minted: 100, clockNow: 102.5)
    #expect(m.beginSession(m))
    #expect(await waitFor { calls.list.contains(Self.startCall) })
    #expect(pty.list.isEmpty, "a proof over 2 s old is no proof")
    #expect(SuperviseAgentHost.shared.ownerPress == nil, "and it is spent either way")
  }

  // #1487 R1-5: the pty merges stderr into the output, so a warning printed first must not stop the quiet retry of a helper with no lock yet
  @Test func aWarningBeforeTheNoSupervisorLineStillRetriesTheStart() async throws {
    let calls = Calls(), pty = PtyCalls()
    let m = try model(sdk: true, calls: calls)
    ptyRecorder(pty)
    let answered = PtyCalls()
    SuperviseAgentHost.shared.ownerRun = { argv, env, _ in
      answered.add(argv, env)
      if answered.list.count < 3 {
        let text = "(node:7) Warning: something\r\n" + SuperviseAgent.noSupervisorLine + " (start it with: x)\r\n"
        return RunResult(status: 1, stdout: Data(), stderr: Data(text.utf8), timedOut: false)
      }
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    try press()
    #expect(m.beginSession(m))
    #expect(await waitFor { answered.list.count >= 3 }, "the start was not asked again after a warning line: \(answered.list.count) tries")
  }

  @Test func aTmuxMainStartIsNotAskedOfTheHelper() async throws {
    let calls = Calls()
    let m = try model(sdk: false, calls: calls)
    _ = m.beginSession(m)
    try? await Task.sleep(nanoseconds: 300_000_000)
    #expect(!calls.list.contains(Self.startCall))
  }

  @Test func aStartTheHelperDidNotTakeIsSaidNotSwallowed() async throws {
    let calls = Calls()
    let m = try model(sdk: true, calls: calls, status: 1)
    _ = m.beginSession(m)
    #expect(await waitFor { m.notice == SupervisorNotice.sdkStartNotSent }, "notice: \(m.notice)")
  }

  // the helper refuses a start from the app while the owner's Stop stands: said plainly, told by the stop marker file, not by the helper's words
  @Test func aStartRefusedBecauseTheOwnerStoppedMainSaysSo() async throws {
    let calls = Calls()
    let refusal = SuperviseAgent.ownerStoppedRefusal + "; he can start it from the phone, or ask for it in a thread first."
    let m = try model(sdk: true, helperPhase: "stopped", calls: calls, status: 1, stderr: refusal)
    let marker = m.workersHome + "/supervisor-stopped"
    defer { try? FileManager.default.removeItem(atPath: m.workersHome + "/" + SdkMainStop.statusFile); try? FileManager.default.removeItem(atPath: marker) }
    try Data("stopped\n".utf8).write(to: URL(fileURLWithPath: marker))
    m.restart()
    #expect(await waitFor { m.notice == SupervisorNotice.sdkStartOwnerStopped }, "notice: \(m.notice)")
    #expect(m.sdkStartRefusal == SupervisorNotice.sdkStartOwnerStopped, "the wait hears the same sentence")
    #expect(SupervisorNotice.sdkStartOwnerStopped == "You stopped your agent. Start it from your phone, or send it a message in a thread.")
    // an agent's stop is not the owner's: the plain failure line stays
    try Data("stopped-by: agent session\n".utf8).write(to: URL(fileURLWithPath: marker))
    m.notice = ""
    m.restart()
    #expect(await waitFor { m.notice == SupervisorNotice.sdkStartNotSent }, "notice: \(m.notice)")
    // no marker at all (a failed first start): the plain failure line
    try? FileManager.default.removeItem(atPath: marker)
    m.notice = ""
    _ = m.beginSession(m)
    #expect(await waitFor { m.notice == SupervisorNotice.sdkStartNotSent }, "notice: \(m.notice)")
  }

  // R1-5: a marker standing is not enough: the failure has to be the helper's owner-stop refusal
  @Test func aPlainFailureWhileTheOwnersMarkerStandsIsNotTheOwnerStopSentence() async throws {
    let calls = Calls()
    let m = try model(sdk: true, helperPhase: "stopped", calls: calls, status: 1, stderr: SuperviseAgent.noSupervisorLine + " (start it with: x)")
    let marker = m.workersHome + "/supervisor-stopped"
    defer { try? FileManager.default.removeItem(atPath: m.workersHome + "/" + SdkMainStop.statusFile); try? FileManager.default.removeItem(atPath: marker) }
    try Data("stopped\n".utf8).write(to: URL(fileURLWithPath: marker))
    m.restart()
    #expect(await waitFor { m.notice == SupervisorNotice.sdkStartNotSent }, "notice: \(m.notice)")
    #expect(calls.starts == 3, "no supervisor three times: asked as often as the host retries")
  }

  // R1-2: the first run asks while the helper's install still runs: "no supervisor is running" is waited out, never a banner
  @Test func aHelperThatHoldsNoLockYetIsAskedAgainAndNothingIsSaid() async throws {
    let calls = Calls()
    let m = try model(sdk: true, calls: calls, status: 0, noSupervisorFirst: 2)
    #expect(m.beginSession(m))
    #expect(await waitFor { calls.starts == 3 }, "starts: \(calls.starts)")
    try? await Task.sleep(nanoseconds: 300_000_000)
    #expect(m.notice.isEmpty, "a banner for a helper that was only starting: \(m.notice)")
    #expect(m.sdkStartRefusal == nil)
    #expect(calls.starts == 3, "once it took the start, no more asks")
  }

  // R1-3: a start the helper could not take ends the setup's wait at once, in the notice's own words
  @Test func aRefusedStartEndsTheSetupWaitAtOnceWithTheNoticesSentence() async throws {
    let calls = Calls()
    let m = try model(sdk: true, helperPhase: "stopped", calls: calls, status: 1, stderr: "talos-app: nope")
    defer { try? FileManager.default.removeItem(atPath: m.workersHome + "/" + SdkMainStop.statusFile) }
    let why = await OnboardingLive.startTalos(model: m, needsServer: false, bound: 20, interval: 0.02)
    #expect(why == SupervisorNotice.sdkStartNotSent, "got \(why ?? "nil"), not the sentence")
    #expect(m.notice == SupervisorNotice.sdkStartNotSent)
  }

  // R1-3: the refusal belongs to one press: the next press that the helper takes clears it, so a later wait never reads an old one
  @Test func aNewPressClearsTheLastRefusal() async throws {
    let calls = Calls()
    let m = try model(sdk: true, calls: calls, status: 1, stderr: "talos-app: nope")
    #expect(m.beginSession(m))
    #expect(await waitFor { m.sdkStartRefusal == SupervisorNotice.sdkStartNotSent })
    calls.answer(status: 0)
    #expect(m.beginSession(m))
    #expect(m.sdkStartRefusal == nil, "the old refusal stood while the new start was asked")
  }

  // R1-1: through the setup's own start, a login left in the file by an earlier launch is not the reason of a start that never launched
  @Test func anOldLoginOnFileIsNotThisStartsSignInWhenNoLaunchRan() async throws {
    let calls = Calls()
    let m = try model(sdk: true, calls: calls, status: 1, stderr: "talos-app: nope")
    let path = m.workersHome + "/" + SdkMainStop.statusFile
    defer { try? FileManager.default.removeItem(atPath: path) }
    let stamp = ISO8601DateFormatter().string(from: Date())
    let old = #"{"v":1,"phase":"stopped","stopReason":"start_failed","startId":"old","needsYou":{"kind":"dialog","dialog":"login"},"supervisor":{"pid":1,"updated":"\#(stamp)"}}"#
    try Data(old.utf8).write(to: URL(fileURLWithPath: path))
    let mark = OnboardingLive.StartMark()
    _ = await OnboardingLive.startTalos(model: m, needsServer: false, bound: 20, interval: 0.02, mark: mark)
    #expect(!mark.signedOut(FileManager.default.contents(atPath: path)), "no launch ran: the old login must not send setup to Sign in")
    // a launch that ran after the mark and wrote its own login is the sign-in
    let later = ISO8601DateFormatter().string(from: Date().addingTimeInterval(5))
    let fresh = old.replacingOccurrences(of: #""startId":"old""#, with: #""startId":"new""#).replacingOccurrences(of: stamp, with: later)
    try Data(fresh.utf8).write(to: URL(fileURLWithPath: path))
    #expect(mark.signedOut(FileManager.default.contents(atPath: path)))
  }

  // item 2: only an owner's press reaches the helper's start
  @Test func nothingButTheTwoPressesAsksTheHelperToStart() throws {
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Sources/TalosDesktop")
    var askers: [String] = [], pressers: [String] = []
    var startWords = 0
    for f in try FileManager.default.contentsOfDirectory(atPath: dir.path).filter({ $0.hasSuffix(".swift") }).sorted() {
      let text = try String(contentsOf: dir.appendingPathComponent(f), encoding: .utf8)
      startWords += text.components(separatedBy: "SuperviseAgent.startArguments").count - 1
      if text.contains("askToStartSdkMain(") && f != "SuperviseAgentHost.swift" { askers.append(f) }
      if text.contains("startSdkMainThroughHelper()") && f != "SdkStartThroughHelper.swift" { pressers.append(f) }
    }
    #expect(startWords == 1, "the start word is built in one place (the host's ask), not in the poll or anywhere else")
    #expect(askers == ["SdkStartThroughHelper.swift"])
    #expect(pressers == ["SupervisorController.swift"], "only Restart's stopped branch; Start again goes through startFromPress: \(pressers)")
  }

  // item 3: the menu
  @Test func restartWhileTheHelperIsStoppedStartsMainAndIsEnabled() async throws {
    let calls = Calls()
    let m = try model(sdk: true, helperPhase: "stopped", calls: calls)
    defer { try? FileManager.default.removeItem(atPath: m.workersHome + "/" + SdkMainStop.statusFile) }  // the scratch home outlives a test
    #expect(m.sdkHelperStoppedNow)
    #expect(RestartAgentMenu.enabled(configured: true, onSdk: true, sdkMainRunning: m.sdkMainRunningNow, helperStopped: m.sdkHelperStoppedNow, sessionIsUp: false, holdsSessionLock: false))
    m.restart()
    #expect(await waitFor { calls.list.contains(Self.startCall) }, "Restart on a stopped Main must send the start: \(calls.list)")
    #expect(!calls.list.contains { $0.first == "/bin/launchctl" }, "a kickstart leaves an owner-stopped Main stopped")
    #expect(m.notice != SupervisorNotice.sdkRestartNothing)
  }

  @Test func aRunningHelperIsNotReadAsStopped() throws {
    let calls = Calls()
    let m = try model(sdk: true, helperPhase: "running", calls: calls)
    defer { try? FileManager.default.removeItem(atPath: m.workersHome + "/" + SdkMainStop.statusFile) }  // the scratch home outlives a test
    #expect(!m.sdkHelperStoppedNow)
    let none = try model(sdk: true, calls: calls)
    #expect(!none.sdkHelperStoppedNow)
    let tmux = try model(sdk: false, helperPhase: "stopped", calls: calls)
    #expect(!tmux.sdkHelperStoppedNow, "a stale file never speaks for a Main that is not on the SDK")
  }

  @Test func theMenuReadsNotRunningWhileTheHelperIsStopped() {
    #expect(StatusCoordinator.session(phase: .idle, onSdk: true, activity: nil, helperStopped: true) == .notStarted)
    #expect(StatusCoordinator.session(phase: .idle, onSdk: true, activity: nil, helperStopped: false) == .running(activity: nil))
    #expect(StatusCoordinator.session(phase: .idle, onSdk: false, activity: nil, helperStopped: false) == .notStarted)
    let lines = HealthModel.summarize(.init(session: StatusCoordinator.session(phase: .idle, onSdk: true, activity: nil, helperStopped: true))).lines
    #expect(lines.first == "Agent: not running")
  }
}
