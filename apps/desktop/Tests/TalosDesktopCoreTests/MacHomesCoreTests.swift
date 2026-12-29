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
}

@Suite("Settings before setup")
struct PreSetupTests {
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

@Suite("One quit rule")
struct QuitPlanTests {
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

@Suite("Review of #139: host lock, launch box, held values, import note")
struct Review139CoreTests {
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
}
