import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

extension WorkerRig {
  /// Like `makeManager`, with the options the builder's rig doesn't expose.
  @discardableResult
  func manager(
    install: Bool = true, idle: Double? = nil, tmux: String? = nil, parkGrace: Double = 2,
    readyTimeout: Double = WorkerRig.startLimit, capHold: Double = 120, busyWindow: Double = 0.5, mainPanePid: @escaping @Sendable () -> Int32 = { 0 },
    now: (@Sendable () -> Double)? = nil, awake: (@Sendable () -> Double)? = nil, probe: SystemProbe? = nil
  ) -> WorkerManager {
    var o = WorkerManager.Options(
      talosHome: talosHome, agentDir: agentDir, claudePath: Rig.fixtures + "/claude",
      permissionFlag: "--dangerously-skip-permissions", tmux: tmux ?? Rig.tmuxPath!, tmuxConf: Rig.tmuxConf)
    o.socket = socket
    o.permissionHook = Rig.hookSource
    o.home = root + "/home"
    o.tick = 0.2
    o.heartbeat = 0.5
    o.readyTimeout = readyTimeout
    o.parkGrace = parkGrace
    o.capHold = capHold
    o.idleSecondsOverride = idle
    o.busyWindow = busyWindow  // `window_activity` is whole seconds: tests with a noisy worker need more than 1 s
    let e = env
    let pr: SystemProbe = probe ?? LiveSystem(loginEnv: { e })
    let m: WorkerManager
    if let now, let awake {
      m = WorkerManager(
        options: o, probe: pr, baseEnv: { e }, mainPanePid: mainPanePid, now: now, awake: awake)
    } else if let now {
      m = WorkerManager(options: o, probe: pr, baseEnv: { e }, mainPanePid: mainPanePid, now: now)
    } else {
      m = WorkerManager(options: o, probe: pr, baseEnv: { e }, mainPanePid: mainPanePid)
    }
    record(m)
    Self.noBackgroundLook(m)
    if install {
      mgr?.detach()
      mgr = m
    }
    return m
  }

  func up(_ id: String) -> Bool { ["live", "busy"].contains(state(id) ?? "") }

  func writeConfig(maxLive: Int, threads: [(String, String?)]) throws {
    let list = threads.map { id, cwd -> String in
      let opts = cwd.map { ",\"session_opts\":{\"cwd\":\"\($0)\"}" } ?? ""
      return "{\"id\":\"\(id)\",\"name\":\"\(id)\",\"kind\":\"fixed\",\"session\":\"dedicated\"\(opts)}"
    }.joined(separator: ",")
    try """
    {"default_thread":"general","dedicated":{"enabled":true,"max_live":\(maxLive)},"threads":[{"id":"general","kind":"fixed"},\(list)]}
    """.write(toFile: talosHome + "/config.json", atomically: true, encoding: .utf8)
  }

  func wakeFile(_ id: String, action: String, reason: String) throws {
    let d = talosHome + "/workers/" + id
    try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    try "{\"v\":1,\"thread_id\":\"\(id)\",\"message_ids\":[],\"at\":\"2026-10-30T00:00:00.000Z\",\"reason\":\"\(reason)\",\"action\":\"\(action)\"}"
      .write(toFile: d + "/wake", atomically: true, encoding: .utf8)
  }

  func tmuxCmd(_ args: [String]) -> RunResult {
    ProcessRunner.run([Rig.tmuxPath!, "-L", socket, "-f", Rig.tmuxConf] + args, env: env, timeout: 5)
  }

  var fileOnDisk: WorkersFile? {
    FileManager.default.contents(atPath: talosHome + "/workers.json").flatMap(WorkersFile.decode)
  }
}

private let reviewScenario = "review-worker.sh"

@Suite("Review OC3 parking", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3Parking {

  /// Spec 2.5: 5 exits in 15 min = `crash_loop`. `restartTimes` is memory only, so a relaunch forgets what the file says.
  @Test func theCrashLoopCountSurvivesARelaunch() throws {
    // The session exits only when the test says so, once the manager has it live: an exit seen while still starting is a failed
    // start (start_failed), never a crash, so a time after ready made the outcome depend on how fast the manager looked.
    let exitNow = NSTemporaryDirectory() + "talos-rv-exit-now-\(UUID().uuidString)"
    defer { unlink(exitNow) }
    let r = try WorkerRig(scenario: reviewScenario, extraEnv: ["FAKE_RV_EXIT_AFTER": "1", "FAKE_RV_EXIT_ON": exitNow])
    defer { r.teardown() }
    var e = WorkersFile.Entry(threadId: "trip", cwd: r.agentDir)
    e.state = "parked"
    e.session_id = "11111111-2222-4333-8444-555555555555"
    let t = Date().timeIntervalSince1970
    e.restarts = (1...4).map { ISOTime.string(t - Double($0) * 10) }
    let f = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-10-30T00:00:00.000Z", workers_supported: true, main_pane_pid: 0), threads: ["trip": e])
    try f.encoded().write(to: URL(fileURLWithPath: r.talosHome + "/workers.json"))
    r.manager()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") }, "\(r.why("trip"))")
    FileManager.default.createFile(atPath: exitNow, contents: nil)
    #expect(r.wait(5) { r.entry("trip")?.error?.code == "crash_loop" }, "\(String(describing: r.state("trip"))) \(r.why("trip"))")
    #expect(r.state("trip") == "failed" && r.entry("trip")?.pane_pid == 0)
    #expect(r.lines(r.log).count == 1, "started once")
  }
}

@Suite("Review OC3 folders and launch", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3Folders {

  /// "One worker per folder" compares raw strings. The bridge doesn't normalise `cwd`.
  @Test(arguments: ["slash", "symlink", "case"])
  func oneWorkerPerFolderSeesThroughAliases(kind: String) throws {
    let r = try WorkerRig(threads: ["aa", "bb"], scenario: reviewScenario)
    defer { r.teardown() }
    let proj = r.root + "/home/proj"
    try FileManager.default.createDirectory(atPath: proj, withIntermediateDirectories: true)
    let alias: String
    switch kind {
    case "slash": alias = proj + "/"
    case "symlink":
      alias = r.root + "/home/link"
      try FileManager.default.createSymbolicLink(atPath: alias, withDestinationPath: proj)
    default: alias = r.root + "/home/PROJ"
    }
    try r.writeConfig(maxLive: 3, threads: [("aa", proj), ("bb", alias)])
    r.manager()
    r.mgr.startTicking()
    try r.wake("aa")
    #expect(r.wait(8) { r.up("aa") })
    try r.wake("bb")
    #expect(r.wait(5) { r.state("bb") == "failed" || r.up("bb") })
    #expect(r.entry("bb")?.error?.code == "folder_claimed", "two workers in one folder (\(kind))")
  }

  /// `talosOnlyMcp` copies the talos-app entry whole, env included, into a file the worker reads.
  @Test func theWorkerMcpConfigCarriesNoTelegramEnv() throws {
    let r = try WorkerRig(scenario: reviewScenario)
    defer { r.teardown() }
    let proj = r.root + "/home/proj"
    try FileManager.default.createDirectory(atPath: proj, withIntermediateDirectories: true)
    try "{\"mcpServers\":{\"talos-app\":{\"command\":\"bun\",\"env\":{\"TALOS_APP_HOME\":\"/x\",\"TELEGRAM_BOT_TOKEN\":\"123:not-a-real-token\",\"TALOS_APP_BRIDGE\":\"1\"}}}}"
      .write(toFile: r.agentDir + "/.mcp.json", atomically: true, encoding: .utf8)
    try r.writeConfig(maxLive: 3, threads: [("trip", proj)])
    r.manager()
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(8) { r.up("trip") })
    let raw = (try? String(contentsOfFile: r.talosHome + "/workers/trip/mcp.json", encoding: .utf8)) ?? ""
    #expect(raw.contains("talos-app"))
    #expect(!raw.contains("TELEGRAM_BOT_TOKEN"), "a token in the worker's mcp.json")
    #expect(!raw.contains("TALOS_APP_BRIDGE"))
  }
}

@Suite("Review OC3 panes and main", .serialized, .enabled(if: Rig.hasTmux))
struct ReviewOC3Panes {
  /// Pane ids restart at %0 with a new tmux server. `advance` never compares the pane's pid with the worker's group, so a
  /// worker whose server was replaced between two ticks is "live" on someone else's pane, and the pointer goes there.
  @Test func aStalePaneIdNeverReachesSomeoneElsesPane() throws {
    let r = try WorkerRig(scenario: reviewScenario)
    defer { r.teardown() }
    r.manager()
    r.firstTick()
    try r.wake("trip")
    #expect(r.wait(8) { r.mgr.tickOnce(); return r.up("trip") })
    #expect(r.wait(3) { r.mgr.tickOnce(); return r.typedLines.count == 1 })
    #expect(r.tmuxCmd(["kill-server"]).ok)
    usleep(300_000)
    // a new server on the same socket, and main comes back first: it gets %0
    let mainTyped = r.root + "/main-typed"
    let out = r.tmuxCmd(["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "agent", "--", "/bin/sh", "-c", "cat >> \(mainTyped)"])
    #expect(out.out.trimmingCharacters(in: .whitespacesAndNewlines) == "%0")
    r.mgr.tickOnce()
    try r.wake("trip")
    r.mgr.tickOnce()
    r.mgr.tickOnce()
    usleep(300_000)
    #expect(r.lines(mainTyped).isEmpty, "the pointer was typed into main's pane")
  }

  /// Spec 4.4: "any worker pane whose argv contains --channels or server:talos-app is a bug, so stop that worker". adopt()
  /// only declines to own it: the file says `parked` and the pane keeps running with its channels.
  @Test func aWorkerPaneWithChannelsIsStoppedOnAdopt() throws {
    let r = try WorkerRig(scenario: "hang.sh")
    defer { r.teardown() }
    r.manager()
    // the leftover words stay in bash's argv, which is all `argvLooksLikeMain` reads
    let res3 = r.tmuxCmd([
      "new-session", "-d", "-P", "-F", "#{pane_pid}", "-s", "t-trip", "--", "/bin/bash", "-c", "sleep 60; true", "claude",
      "--channels", "server:talos-app",
    ])
    let panePid = Int32(res3.out.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 0
    #expect(panePid > 1)
    var e = WorkersFile.Entry(threadId: "trip", cwd: r.agentDir)
    e.state = "live"
    e.session_id = "11111111-2222-4333-8444-555555555555"
    e.pane_pid = panePid
    let f = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-10-30T00:00:00.000Z", workers_supported: true, main_pane_pid: 0), threads: ["trip": e])
    try f.encoded().write(to: URL(fileURLWithPath: r.talosHome + "/workers.json"))
    r.mgr.tickOnce()
    r.mgr.tickOnce()
    #expect(r.wait(10) { !r.tmuxCmd(["has-session", "-t", "=t-trip"]).ok }, "a pane with channels is still running: \(String(describing: r.state("trip")))")
  }
}
