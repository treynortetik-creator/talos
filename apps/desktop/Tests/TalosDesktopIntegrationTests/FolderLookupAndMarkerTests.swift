import Foundation
import Testing
@testable import TalosDesktopCore
@testable import TalosSupervisor

private func snap(_ pid: Int32, ppid: Int32 = 1, pgid: Int32? = nil, _ argv: [String], cwd: String? = "/home/alex/agent") -> ProcessSnapshot {
  ProcessSnapshot(pid: pid, ppid: ppid, pgid: pgid ?? pid, startTime: Double(pid), argv: argv, env: ["TALOS_APP_BRIDGE": "1"], cwd: cwd)
}

/// Adopt's lookup, as the window calls it: the program saved is the holder group's Claude, never bun.
@Suite("Adopt's session lookup")
struct SessionLookupTests {
  private let probe = LiveSystem(loginEnv: { ["PATH": "/usr/bin:/bin"] })

  @Test func theGroupsClaudeIsSavedNotTheBunThatLeadsIt() {
    let bun = snap(40, ["bun", "--no-env-file", "run", "/c/apps/bridge/src/cli.ts", "start"])
    let claude = snap(41, ppid: 40, pgid: 40, ["/home/alex/.local/bin/claude", "--channels", "server:talos-app"])
    let table: [Int32: ProcessSnapshot] = [40: bun, 41: claude]
    let holder = TakeoverCheck.Blocker(resource: .bridge, holderPid: 40, sessionPid: 40, folder: "/home/alex/agent")
    let found = SessionLookup.look(blockers: [holder], claudePath: "auto", probe: probe, snapshot: { table[$0] }, groupPids: { _ in [40, 41] })
    #expect(found.plan?.claudePath == "/home/alex/.local/bin/claude", "never bun: \(String(describing: found.plan?.claudePath))")
    #expect(found.plan?.pid == 41)
  }

  /// R1-3: Adopt reads the session with the claude threads start (~/.local/bin first), not the first one on a plain PATH.
  @Test func theAgentsListingRunsTheClaudeInLocalBinNotAnOldOneOnThePath() throws {
    let root = NSTemporaryDirectory() + "talos-bin-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: root) }
    let marker = root + "/ran"
    for (dir, name) in [(root + "/old-bin", "old"), (root + "/home/.local/bin", "new")] {
      try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      FileManager.default.createFile(
        atPath: dir + "/claude", contents: Data("#!/bin/sh\necho \(name) >> '\(marker)'\necho '[]'\n".utf8), attributes: [.posixPermissions: 0o755])
    }
    let env = ["HOME": root + "/home", "PATH": root + "/old-bin:/usr/bin:/bin"]
    let bun = snap(40, ["bun", "run", "x.ts"])
    let claude = snap(41, ppid: 40, pgid: 40, ["/h/.local/bin/claude", "--channels", "server:talos-app"])
    let table: [Int32: ProcessSnapshot] = [40: bun, 41: claude]
    let holder = TakeoverCheck.Blocker(resource: .bridge, holderPid: 40, sessionPid: 40, folder: "/home/alex/agent")
    _ = SessionLookup.look(
      blockers: [holder], claudePath: "auto", probe: LiveSystem(loginEnv: { env }), snapshot: { table[$0] }, groupPids: { _ in [40, 41] })
    let said = (try? String(contentsOfFile: marker, encoding: .utf8)) ?? ""
    #expect(said.split(separator: "\n").allSatisfy { $0 == "new" } && !said.isEmpty, "ran: \(said)")
  }

  @Test func aGroupWithNoClaudeIsRefusedAndAFolderCheckThatFailedIsNoSession() {
    let bun = snap(40, ["bun", "run", "x.ts"])
    let holder = TakeoverCheck.Blocker(resource: .bridge, holderPid: 40, sessionPid: 40, folder: nil)
    let none = SessionLookup.look(blockers: [holder], claudePath: "auto", probe: probe, snapshot: { $0 == 40 ? bun : nil }, groupPids: { _ in [40] })
    #expect(none.plan == nil && none.note.contains("running bun, not Claude"))
    let unknown = TakeoverCheck.Blocker(resource: .folderUnknown, holderPid: 0, sessionPid: 0, folder: nil)
    let only = SessionLookup.look(blockers: [unknown], claudePath: "auto", probe: probe, snapshot: { _ in nil }, groupPids: { _ in nil })
    #expect(only.plan == nil && only.note == "No other session holds Telegram or the bridge.")
  }
}

func markerHost(_ reply: @escaping @Sendable ([String]) -> RunResult) -> TmuxPtyHost {
  let dir = NSTemporaryDirectory() + "talos-marker-\(UUID().uuidString.prefix(8))"
  try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
  return TmuxPtyHost(
    commands: TmuxCommands(tmux: "/usr/bin/true", socket: "talos-test-\(getpid())-m\(UInt32.random(in: 0..<UInt32.max))", configPath: "/dev/null"),
    launchDir: dir, baseEnv: [:], pollInterval: 60, runner: { argv, _, _ in reply(argv) }, sendSignal: { _, _ in })
}

/// A tmux that does not answer for the marker is never "no marker".
@Suite("Launch marker, three ways")
struct MarkerReadTests {
  @Test func aTimedOutShowOptionsIsUnknownAndOnlyTmuxsOwnWordsMeanAbsent() {
    #expect(markerHost { _ in TmuxUnknownUnitTests.Script.timeout }.markerRead("talos_launch") == .unknown)
    #expect(markerHost { _ in TmuxUnknownUnitTests.Script.fail("no server running on /tmp/tmux-501/talos") }.markerRead("talos_launch") == .unknown)
    #expect(markerHost { _ in TmuxUnknownUnitTests.Script.fail("invalid option: @talos_launch") }.markerRead("talos_launch") == .absent)
    #expect(markerHost { _ in TmuxUnknownUnitTests.Script.ok("abc\n") }.markerRead("talos_launch") == .set("abc"))
  }

  @Test func theLaunchMarkersGoOutInTheCommandThatMakesThePane() {
    let sent = Sent()
    let h = markerHost { argv in
      sent.add(argv)
      return argv.contains("has-session") ? TmuxUnknownUnitTests.Script.fail("can't find session: agent") : TmuxUnknownUnitTests.Script.ok("%1")
    }
    h.setPendingMarkers(["talos_launch": "abc", "talos_session": "sid"])
    _ = try? h.start(executable: "/bin/true", args: [], env: [:], cwd: "/")
    let create = sent.all.first { $0.contains("new-session") }
    #expect(create?.joined(separator: " ").contains("; set-option -t =agent: @talos_launch abc ; set-option -t =agent: @talos_session sid") == true, "\(String(describing: create))")
    #expect(!sent.all.contains { $0.contains("@talos_launch") && !$0.contains("new-session") }, "no later separate write that a crash could miss")
  }

  @Test func aServerWhoseArgvCarriesTheMarkerCommandsIsStillTheServer() {
    let argv = "/opt/homebrew/bin/tmux -L talos -f /c.conf new-session -d -P -F #{pane_id} -s agent -c /x -- /bin/sh /tmp/launch ; set-option -t =agent: @talos_launch abc"
    #expect(TmuxPtyHost.listsServer(argv + "\n", socket: "talos"), "the argv the server keeps names set-option too")
    #expect(!TmuxPtyHost.listsServer("/opt/homebrew/bin/tmux -L talos -f /c.conf set-option -t =agent: @x y\n", socket: "talos"), "a client is not a server")
    #expect(!TmuxPtyHost.listsServer("/opt/homebrew/bin/tmux -L talos -f /c.conf new-window -d ; set-option -t =agent: @x y\n", socket: "talos"), "a launch client is not the server either")
  }

  @Test func aMarkerWriteTmuxRefusedIsToldToTheCaller() {
    #expect(!markerHost { _ in TmuxUnknownUnitTests.Script.timeout }.setMarkerChecked("talos_launch", "x"))
    #expect(markerHost { _ in TmuxUnknownUnitTests.Script.ok("") }.setMarkerChecked("talos_launch", "x"))
  }
}

@Suite("Reading the machine for another agent")
struct MachineReadTests {
  @Test func theProcessListHasThisProcessWithItsProgramName() throws {
    let all = try #require(ProcessInspect.sameUserProcs())
    let me = all.first { $0.pid == getpid() }
    #expect(me != nil && !(me?.comm.isEmpty ?? true))
    #expect(all.count < 100_000)
  }

  @Test func aPidFileThatChangedWhileItWasBeingClearedIsPutBack() throws {
    let dir = NSTemporaryDirectory() + "talos-pidfile-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/bot.pid"
    let probe = LiveSystem()
    try Data("111\n".utf8).write(to: URL(fileURLWithPath: path))
    #expect(probe.removeFileIfUnchanged(path, expected: Data("111\n".utf8)))
    #expect(!FileManager.default.fileExists(atPath: path))
    try Data("222\n".utf8).write(to: URL(fileURLWithPath: path))
    #expect(!probe.removeFileIfUnchanged(path, expected: Data("111\n".utf8)), "it holds something else now")
    #expect(try String(contentsOfFile: path, encoding: .utf8) == "222\n", "put back untouched")
    #expect((try FileManager.default.contentsOfDirectory(atPath: dir)) == ["bot.pid"], "no leftover aside file")
  }
}

final class Sent: @unchecked Sendable {
  private let lock = NSLock()
  private var v: [[String]] = []
  func add(_ a: [String]) { lock.withLock { v.append(a) } }
  var all: [[String]] { lock.withLock { v } }
}

@Suite("A busy terminal server")
struct PaneListingTests {
  @Test func aRefusalOnTalosOwnSocketIsUnknownWhileItsServerRunsAndNothingOnceItIsGone() {
    let own = "/private/tmp/tmux-501/talos"
    #expect(LiveSystem.paneListing(socket: own, status: 1, timedOut: false, stdout: "", talosServerRuns: { true }) == .unknown)
    #expect(LiveSystem.paneListing(socket: own, status: 1, timedOut: false, stdout: "", talosServerRuns: { false }) == .noServer)
    #expect(LiveSystem.paneListing(socket: own, status: 15, timedOut: true, stdout: "", talosServerRuns: { false }) == .unknown)
    #expect(LiveSystem.paneListing(socket: "/private/tmp/tmux-501/default", status: 1, timedOut: false, stdout: "", talosServerRuns: { true }) == .noServer, "another socket's refusal is a dead socket file")
    guard case .panes(let p) = LiveSystem.paneListing(socket: own, status: 0, timedOut: false, stdout: "50\ts\t/x\n", talosServerRuns: { true }) else {
      Issue.record("not panes")
      return
    }
    #expect(p.map(\.panePid) == [50])
  }
}
