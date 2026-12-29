import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("TakeoverCheck")
struct TakeoverCheckTests {
  let ours: Int32 = 500
  func snap(_ pid: Int32, pgid: Int32, start: Double = 1000, argv: [String], cwd: String? = nil) -> ProcessSnapshot {
    ProcessSnapshot(pid: pid, ppid: 1, pgid: pgid, startTime: start, argv: argv, cwd: cwd)
  }
  var poller: [String] { ["bun", "run", "--cwd", "/x", "server.ts"] }

  @Test func aPollerInAnotherGroupBlocks() {
    let i = TakeoverCheck.Inputs(
      ourPgids: [ours], botPid: .init(pid: 42, fileModifiedAt: 1001, holder: snap(42, pgid: 40, argv: poller)),
      bridgePid: nil, agents: nil, processes: [40: snap(40, pgid: 40, argv: ["claude"], cwd: "/other")])
    let b = TakeoverCheck.check(i)
    #expect(b.count == 1)
    #expect(b.first?.resource == .telegram)
    #expect(b.first?.sessionPid == 40)
    #expect(b.first?.message == "Another Claude (pid 40, folder /other) is already using Telegram. Quit it first, or press \u{201C}Take over a running agent\u{201D} to take it over.")
  }

  @Test func aRecycledBotPidIsIgnored() {
    // bot.pid names a pid that now belongs to a process started after the file was written.
    let i = TakeoverCheck.Inputs(
      ourPgids: [ours],
      botPid: .init(pid: 42, fileModifiedAt: 1000, holder: snap(42, pgid: 40, start: 5000, argv: poller)),
      bridgePid: nil, agents: nil, processes: [:])
    #expect(TakeoverCheck.check(i).isEmpty)
    let notAPoller = TakeoverCheck.Inputs(
      ourPgids: [ours], botPid: .init(pid: 42, fileModifiedAt: 1001, holder: snap(42, pgid: 40, argv: ["vim"])),
      bridgePid: nil, agents: nil, processes: [:])
    #expect(TakeoverCheck.check(notAPoller).isEmpty)
  }

  @Test func theBridgeNeedsTheSameStartTimeAndEntry() {
    let rec = TakeoverCheck.BridgePidRecord(pid: 9, startedAt: "Thu Oct 29 10:00:00 2026", instance: "i")
    let live = PsInfo(lstart: "Thu Oct 29 10:00:00 2026", command: "bun apps/bridge/src/server.ts")
    let h = snap(9, pgid: 8, argv: ["bun", "apps/bridge/src/server.ts"])
    func run(_ ps: PsInfo?, _ g: Set<Int32> = [500]) -> [TakeoverCheck.Blocker] {
      TakeoverCheck.check(
        .init(ourPgids: g, botPid: nil, bridgePid: .init(record: rec, ps: ps, holder: h), agents: nil, processes: [:]))
    }
    #expect(run(live).map(\.resource) == [.bridge])
    #expect(run(live, [8]).isEmpty, "inside our group")
    #expect(run(PsInfo(lstart: "Fri Oct 30 10:00:00 2026", command: live.command)).isEmpty, "recycled pid")
    #expect(run(PsInfo(lstart: rec.startedAt, command: "sleep 9")).isEmpty, "not a bridge")
    #expect(run(nil).isEmpty, "gone")
  }

  @Test func anInteractiveSessionAnywhereWithChannelsBlocks() {
    let agents = [
      AgentEntry(kind: "interactive", pid: 60, sessionId: "s", status: "idle", cwd: "/elsewhere"),
      AgentEntry(kind: "interactive", pid: 61, sessionId: "t", status: "idle", cwd: "/quiet"),
      AgentEntry(kind: "interactive", pid: ours, sessionId: "u", status: "idle", cwd: "/ours"),
      AgentEntry(kind: "background", pid: 62, sessionId: "v", status: nil, cwd: "/bg"),
    ]
    let procs: [Int32: ProcessSnapshot] = [
      60: snap(60, pgid: 60, argv: ["claude", "--dangerously-load-development-channels", "server:talos-app"]),
      61: snap(61, pgid: 61, argv: ["claude", "--model", "x"]),
      ours: snap(ours, pgid: ours, argv: ["claude", "--channels", "plugin:t@x"]),
      62: snap(62, pgid: 62, argv: ["claude", "--channels", "x"]),
    ]
    let b = TakeoverCheck.check(.init(ourPgids: [ours], botPid: nil, bridgePid: nil, agents: agents, processes: procs))
    #expect(b.map(\.sessionPid) == [60])
    #expect(b.first?.folder == "/elsewhere")
    #expect(TakeoverCheck.argvHoldsChannels(["--channels=plugin:x"]))
    #expect(TakeoverCheck.argvHoldsChannels(["a,server:talos-app"]))
    #expect(!TakeoverCheck.argvHoldsChannels(["server:talos-app-evil"]))
  }
}

@Suite("TmuxCommands")
struct TmuxCommandsTests {
  let t = TmuxCommands(tmux: "/opt/tmux", socket: "talos", configPath: "/app/tmux.conf")

  // tmux ends a command at an argv element ending in `;` and starts the next command after it (OBSERVED, tmux 3.8: `be brief;`
  // then `plain` ran as a command named `plain`). One backslash before that last `;` is removed by tmux and the element arrives
  // as typed, including one that already ended in `\;` (it is sent as `\\;`).
  static let semicolons = ["be brief;", ";", "a\\;", "mid;dle", "two;;", "-p", ""]
  static let semicolonsSent = ["be brief\\;", "\\;", "a\\\\;", "mid;dle", "two;\\;", "-p", ""]

  @Test func everyUserElementOfAPaneCommandIsEscapedForTmux() {
    let p = t.withPane("%7")
    let s = t.newSession(argv: Self.semicolons, cwd: "/a;")
    #expect(s.contains("/a\\;"))
    #expect(s.suffix(Self.semicolons.count) == Self.semicolonsSent[...])
    let w = t.newWindow(argv: Self.semicolons, cwd: "/a;")
    #expect(w.suffix(Self.semicolons.count) == Self.semicolonsSent[...])
    #expect(w.contains("/a\\;"))
    let r = p.respawnPane(argv: Self.semicolons, cwd: "/a;")
    // the agent's elements are escaped; the `;` that starts the clear-history command is a real separator and stays one
    #expect(r.suffix(4) == [";", "clear-history", "-t", "%7"])
    #expect(Array(r.dropLast(4).suffix(Self.semicolons.count)) == Self.semicolonsSent)
    #expect(r.contains("/a\\;"))
  }

  @Test func aSendCountsOnlyOnItsOwnMarker() {
    #expect(TmuxCommands.parseModeSend("talos-sent\n") == true && TmuxCommands.parseModeSend(" talos-sent ") == true)
    #expect(TmuxCommands.parseModeSend("talos-in-mode\n") == false)
    for junk in ["", "0", "1", "talos-in-mode\ntalos-sent", "talos-sent extra", "talos-in-mode extra", "sent"] {
      #expect(TmuxCommands.parseModeSend(junk) == nil, "\(junk)")
    }
  }
}
