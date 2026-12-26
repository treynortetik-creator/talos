import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

// Mac settings get one home (SETTINGS-MAP 3.1, 3.2). Each suite below backs one claim of the PR.

private let home = "/home/alex"

private func configured() -> DesktopConfig {
  var c = DesktopConfig.defaults
  c.agentDir = "/home/alex/agent"
  c.claudePath = "auto"
  c.args = ["--dangerously-skip-permissions", "--channels", "plugin:telegram"]
  c.env = ["TALOS_APP_HOME": "/home/alex/.config/talos/app", "SECRET_TOKEN": "s3cr3t-value-123"]
  c.session = DesktopConfig.Session(
    id: "11111111-2222-4333-8444-555555555555", previousIds: ["aaaaaaaa-2222-4333-8444-555555555555"],
    confirmedAt: "2026-11-01T10:00:00Z", confirmedCliVersion: "2.1.0", approvedDevChannels: ["server:talos-app"])
  return c
}

// MARK: launch command (U4)

@Suite("Launch command edit")
struct LaunchEditTests {

  @Test func envValuesAreNeverRenderedOnlyNames() {
    let c = configured()
    let shown = LaunchEdit.line(for: c) + "\n" + LaunchEdit.envLine(c)
    #expect(!shown.contains("s3cr3t-value-123"))
    #expect(!shown.contains("/home/alex/.config/talos/app"))
    #expect(shown.contains("SECRET_TOKEN") && shown.contains("TALOS_APP_HOME"))
    #expect(LaunchEdit.envNames(c) == ["SECRET_TOKEN", "TALOS_APP_HOME"], "sorted, names only")
    #expect(LaunchEdit.envLine(.defaults).contains("No environment variables"))
  }

  @Test func aCdOrAResumeIdIsRefused() {
    let c = configured()
    #expect(LaunchEdit.evaluate("cd /home/alex/x && claude", against: c, home: home) == .refused(LaunchEdit.folderPointer))
    #expect(
      LaunchEdit.evaluate("claude --resume 99999999-2222-4333-8444-555555555555", against: c, home: home)
        == .refused(LaunchEdit.resumePointer))
  }

  @Test(arguments: [
    ("", "The command is empty."),
    ("claude; rm -rf /", "Talos runs claude without a shell, so `;` isn't supported."),
    ("claude $HOME", "Talos runs claude without a shell, so `$` (variables and $(…)) isn't supported."),
    ("bash -c x", "The command must run claude, not bash."),
    ("claude 'unclosed", "A quote is not closed."),
    ("claude -p hi", "-p runs claude headless; the live session must be interactive."),
    ("claude --resume nope", "--resume needs a session id (a UUID), not nope."),
  ])
  func aParseErrorKeepsTheOldValueAndGivesTheReason(line: String, reason: String) {
    let c = configured()
    #expect(LaunchEdit.evaluate(line, against: c, home: home) == .refused(reason))
  }

  @Test func realTerminalCommandFromCopyIsRefusedBecauseItCarriesEnvironment() {
    // The "Copy Terminal command" output is the real rollback command: folder, env, program, args, resume id.
    let c = configured()
    let copied = LaunchSpec(
      agentDir: c.agentDir, env: c.env, program: "claude", args: c.args, resumeId: c.session.id
    ).render()
    guard case .refused(let all) = LaunchEdit.evaluate(copied, against: c, home: home) else { Issue.record("refused"); return }
    #expect(all.contains(LaunchEdit.folderPointer) && all.contains(LaunchEdit.envPointer) && all.contains(LaunchEdit.resumePointer))
    let onlyEnv = copied.replacingOccurrences(of: "cd /home/alex/agent && ", with: "")
      .replacingOccurrences(of: " --resume 11111111-2222-4333-8444-555555555555", with: "")
    #expect(LaunchEdit.evaluate(onlyEnv, against: c, home: home) == .refused(LaunchEdit.envPointer))
  }

}

// MARK: host and the file's tolerance

// MARK: start_at_login

// MARK: threads (U5)

// MARK: pre-setup (U8)

@Suite("Settings before setup")
struct PreSetupTests {
  @Test func valuesComeBackOnTheNextLaunchWithoutAFile() {
    let store = MemoryStore()
    var c = DesktopConfig.defaults
    c.autoRestart = false
    c.agentDir = "/home/alex/other"
    c.host = .tmux
    c.notifyThread = "daily"
    c.keepAwakeOnAC = true
    c.relayUrl = "https://relay.alex.example"
    c.talosAppCommand = ["bun", "run", "/home/alex/cli.ts"]
    PreSetup.record(c, in: store)
    // "a quit": a new process sees only the store.
    let next = PreSetup.startupConfig(file: nil, store: store)
    #expect(next == c)
  }

  @Test func aFileIsTheTruthAndHeldValuesAreStale() {
    let store = MemoryStore()
    var held = DesktopConfig.defaults
    held.autoRestart = false
    PreSetup.record(held, in: store)
    var file = DesktopConfig.defaults
    file.autoRestart = true
    #expect(PreSetup.startupConfig(file: file, store: store).autoRestart)
  }

  @Test func importAndAdoptMergeThenOnlyAFileThatExistsClearsTheStore() {
    let store = MemoryStore()
    var c = DesktopConfig.defaults
    c.keepAwakeOnAC = true
    PreSetup.record(c, in: store)
    let merged = PreSetup.merged(into: configured(), store: store)
    #expect(merged.keepAwakeOnAC)
    #expect(merged.args == configured().args && merged.env == configured().env, "the launch command is never part of it")
    #expect(merged.session == configured().session)
    PreSetup.finish(store: store, fileExists: false)  // the write failed
    #expect(PreSetup.load(store) != nil, "a failed write must not lose the held values")
    PreSetup.finish(store: store, fileExists: true)
    #expect(PreSetup.load(store) == nil)
  }

}

// MARK: quitting (U9 remainder)

@Suite("One quit rule")
struct QuitPlanTests {
  typealias I = QuitPlan.Inputs
  @Test func ownedTerminalStopsFirstTmuxLetsTheAgentRun() {
    #expect(QuitPlan.decide(I(hostKeepsAgent: false, sessionActive: true)) == .stopThenTerminate)
    #expect(QuitPlan.decide(I(hostKeepsAgent: false, sessionActive: false)) == .terminateNow)
    #expect(QuitPlan.decide(I(hostKeepsAgent: true, sessionActive: true)) == .terminateNow)
  }

  /// #1555: a plain quit on the app's own terminal stops the app's pane, never SDK Main: the background helper runs that and keeps
  /// it running when the app quits. Only the owner's "Quit and stop" sends the helper the Stop, which stands until a Start.
  /// A busy agent waits to move, or may not: the setting names one side, it runs on the other, and a Stop has to reach both.
  @Test func aStopReachesTheSideThatRunsAndTheOneTheAgentMovesTo() {
    func place(window: Bool = false, sdk: Bool = false, set: Bool) -> [Bool] {
      let p = AgentPlace(windowUp: window, sdkUp: sdk, setToSdk: set)
      #expect(QuitPlan.stopsSdkMain(stopRequested: true, onSdk: p.stopsHelper) == p.stopsHelper && !QuitPlan.stopsSdkMain(stopRequested: false, onSdk: true))
      let start = RestartAgentMenu.offersStart(configured: true, onSdk: p.onSdk, sdkMainRunning: sdk, helperStopped: true)
      return [p.onSdk, p.isUp, p.moveWaits, p.stopsWindow, p.stopsHelper, start]
    }
    #expect(place(window: true, set: true) == [false, true, true, true, true, false], "works in a window, set to run without")
    #expect(place(sdk: true, set: false) == [true, true, true, true, true, false], "the other way")
    #expect(place(window: true, set: false) == [false, true, false, true, false, false] && place(sdk: true, set: true) == [true, true, false, false, true, false])
    #expect(place(set: true) == [true, false, false, false, true, true] && place(set: false) == [false, false, false, true, false, false])
  }

  @Test func aLogoutOrShutdownNeverWaits() {
    for keeps in [true, false] {
      for stop in [true, false] {
        for active in [true, false] {
          let d = QuitPlan.decide(I(systemPowerOff: true, hostKeepsAgent: keeps, stopRequested: stop, sessionActive: active))
          #expect(d != .stopThenTerminate, "keeps=\(keeps) stop=\(stop) active=\(active)")
        }
      }
    }
    #expect(QuitPlan.decide(I(systemPowerOff: true, hostKeepsAgent: false, sessionActive: true)) == .terminateNowAfterStopRequest)
    #expect(QuitPlan.decide(I(systemPowerOff: true, hostKeepsAgent: true, sessionActive: true)) == .terminateNow)
  }
}

@Suite("Quit driver")
struct QuitDriverTests {
  final class World: @unchecked Sendable {
    let lock = NSLock()
    var now = 1_000_000.0
    var stopCalls = 0
    var stopped = false
    var finishes: [Bool] = []
    func make(limit: Double = 15) -> QuitDriver {
      QuitDriver(
        limit: limit, uptime: { self.lock.withLock { self.now } },
        stop: { self.lock.withLock { self.stopCalls += 1 } },
        isStopped: { self.lock.withLock { self.stopped } },
        finish: { t in self.lock.withLock { self.finishes.append(t) } })
    }
    func advance(_ s: Double) { lock.withLock { now += s } }
    func setStopped() { lock.withLock { stopped = true } }
  }

  @Test func startsTheStopOnceAndEndsOnceWhenStopped() {
    let w = World()
    let d = w.make()
    #expect(d.begin())
    #expect(!d.begin(), "a second Quit joins the same stop")
    d.poll()
    #expect(w.finishes.isEmpty && d.isRunning)
    w.setStopped()
    d.poll(); d.poll(); d.poll()
    #expect(w.finishes == [false], "ended once, not timed out")
    #expect(w.stopCalls == 1)
    #expect(!d.begin(), "after the end, nothing restarts")
    #expect(d.isFinished)
  }

  @Test func neverHangsWhenTheAgentDoesNotStop() {
    let w = World()
    let d = w.make(limit: 15)
    d.begin()
    w.advance(14.9)
    d.poll()
    #expect(w.finishes.isEmpty)
    w.advance(0.2)
    d.poll()
    #expect(w.finishes == [true], "the limit passed: quit anyway")
  }

}

// MARK: Permissions row for notifications (M3, S1)

// MARK: first run (U6, U7)

// MARK: names and wording (M22 to M30, O6, M25)

// MARK: review of #139

@Suite("Review of #139: host lock, launch box, held values, import note")
struct Review139CoreTests {

  @Test func workersFileSaysWhenAnAgentMayStillBeRunning() {
    func file(_ states: [String]) -> WorkersFile {
      var f = WorkersFile(
        supervisor: .init(pid: 1, heartbeat_at: "2026-11-01T00:00:00Z", workers_supported: true, main_pane_pid: 0), threads: [:])
      for (i, s) in states.enumerated() {
        var e = WorkersFile.Entry(threadId: "t\(i)", cwd: "/home/alex/agent")
        e.state = s
        f.threads["t\(i)"] = e
      }
      return f
    }
    #expect(!file([]).anyMayBeRunning)
    #expect(!file(["off", "parked", "failed"]).anyMayBeRunning)
    for s in ["starting", "live", "busy", "parking", "stopping", "a-state-from-a-newer-copy"] {
      #expect(file(["off", s]).anyMayBeRunning, "\(s) may have a process behind it")
    }
  }

  @Test func aSavedHostThatDiffersFromTheRunningOneBlocksStart() {
    // running on Talos's own terminal; the owner picked tmux (or automatic) and tmux is usable: the agent would start here and be
    // left alive under tmux at the next launch
    for c in [DesktopConfig.Host.tmux, .auto] {
      #expect(HostChoice.startBlock(saved: c, runningTmux: false, tmuxUsable: true) != nil)
    }
    // running on tmux; the owner picked Talos's own terminal
    #expect(HostChoice.startBlock(saved: .direct, runningTmux: true, tmuxUsable: true) != nil)
    // no mismatch
    #expect(HostChoice.startBlock(saved: .auto, runningTmux: true, tmuxUsable: true) == nil)
    #expect(HostChoice.startBlock(saved: .direct, runningTmux: false, tmuxUsable: true) == nil)
    #expect(HostChoice.startBlock(saved: .tmux, runningTmux: false, tmuxUsable: false) == nil, "no tmux: both mean the own terminal")
    #expect(HostChoice.startBlock(saved: .auto, runningTmux: false, tmuxUsable: false) == nil)
  }

  // #1773: the background helper runs an agent on the SDK, so it outlives Talos whatever the saved host is
  @Test func theKeepWorkingSwitchIsOnAndLockedWhileTheAgentRunsOnTheSdk() {
    for c in [DesktopConfig.Host.auto, .tmux, .direct] {
      #expect(KeepWorking.isOn(choice: c, tmuxUsable: false, onSdk: true))
      #expect(KeepWorking.lockNote(sessionUp: false, workersRunning: true, helperAvailable: false, onSdk: true) == KeepWorking.onSdkNote)
    }
    #expect(!KeepWorking.isOn(choice: .direct, tmuxUsable: true), "in a terminal the saved choice decides")
    #expect(KeepWorking.lockNote(sessionUp: false, workersRunning: false, helperAvailable: true) == nil)
  }

  @Test func heldValuesAreOnlyLaidOverWhileThereIsNoFile() {
    let store = MemoryStore()
    var held = DesktopConfig.defaults
    held.relayUrl = "https://old.example.com"
    held.agentDir = "/home/alex/old"
    PreSetup.record(held, in: store)
    store.setString("ctrl+opt+Space", forKey: PreSetup.hotkeyKey)
    var live = DesktopConfig.defaults
    live.relayUrl = "https://new.example.com"
    live.agentDir = "/home/alex/new"
    live.hotkeys.compose = "cmd+shift+K"
    let before = PreSetup.base(for: live, configured: false, store: store)
    #expect(before.relayUrl == "https://old.example.com" && before.hotkeys.compose == "ctrl+opt+Space", "setup: held values win")
    let after = PreSetup.base(for: live, configured: true, store: store)
    #expect(after == live, "with a file, nothing held is laid over it")
  }

}
