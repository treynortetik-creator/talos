import Foundation
import TalosDesktopCore

/// What the supervisor remembers about the guards across starts of Main, for this run of the app.
struct GuardsRefreshState {
  /// A failed refresh was said on the phone (once per run).
  var failureTold = false
  /// Starts of Main in a row whose refresh found another one running, and whether that was said.
  var busyInARow = 0
  var busyTold = false
  /// The bun the owner was last told the hook moved to.
  var bunTold: String?
  /// Main's pinned bun or cli.ts found gone: the pin, whether the owner was told, and whether Main was restarted for it.
  var goneFor: String?
  var goneTold = false
  var goneRestarted = false
  var goneCheckedAt: Double?
  /// The stale guard hooks of the agent folder's own settings the owner was told about (`AgentFolderHooks.key`); a different set is told again.
  var folderHooksTold: String?
}

extension Supervisor {
  /// Before each start of Main, while the guards are installed: the bridge's own `guards refresh` (guards/refresh.ts), run as
  /// `<bun> <checkout>/apps/bridge/src/cli.ts guards refresh` with the bun from a fixed list (`GuardsRefresh.bunCandidates`, by its
  /// real path) and the cli.ts of the checkout the installed hook names, in an environment of three fixed variables. Nothing comes from
  /// desktop.json (`talos_app_command`, its PATH or env) or the agent folder, which a session can edit (Fable R1-1); a bun or a cli.ts
  /// inside the Talos home, the agent folder, a thread's folder or a temp folder is refused before anything runs. The app only runs it
  /// and reads its one line (`GuardsRefresh.parse`). Not installed: nothing runs. A change gets an audit row naming what changed, and
  /// a new bun is told to the owner once; a failure gets a row and one phone line per run, and Main starts under the guards as they were.
  func refreshGuards(env _: [String: String]) {
    checkFolderHooks()  // whether or not the guards are installed: an old install may have left a hook in the folder's own settings
    guard let data = probe.readFile(GuardsSettings.path(talosHome: talosAppHome)) else {
      if config.ownCheck == true { installOwnCheck() }
      return
    }
    let pinned = GuardsRefresh.pins(settings: data).map { Self.realPath($0.bun) ?? $0.bun }
    let outcome = runGuardsRefresh(data)
    // the owner hears once whenever the bun the app finds is not the one the hook was pinned to, whatever the refresh said (R2-3)
    if let pinned, let chosen = chosenBun(), chosen != pinned, guardsRefresh.bunTold != chosen {
      guardsRefresh.bunTold = chosen
      let moved: Bool = { if case .changed(let c) = outcome { return c.contains(.bun) } else { return false } }()
      // moved: repaired by itself, so only the log says it
      audit(moved ? "guards_bun_moved" : "guards_bun_differs", ["pinned": pinned, "chosen": chosen])
      if !moved { tellNotUpdated() }
    }
    if case .refused("busy") = outcome {
      guardsRefresh.busyInARow += 1
    } else {
      guardsRefresh.busyInARow = 0
    }
    guard let report = GuardsRefresh.report(outcome) else { return }
    audit(report.event, report.fields)
    if guardsRefresh.busyInARow >= GuardsRefresh.busyLimit, !guardsRefresh.busyTold {
      tellNotUpdated()
      guardsRefresh.busyTold = guardsRefresh.failureTold
    }
    if report.tellOwner, !guardsRefresh.failureTold { tellNotUpdated() }
  }

  /// "Protect Talos's own settings" is on and the check is not there yet (a new Mac, or just switched on): the same command puts it there. With
  /// no hook to name the checkout, the program is found as for every other owner-only call (`OwnerCli`).
  private func installOwnCheck() {
    let found = OwnerCli.resolve(
      OwnerCli.Inputs(
        home: options.home, talosHome: talosAppHome, agentDir: config.expandedAgentDir(home: options.home), bunCandidates: options.guardsBunCandidates,
        tmpRoots: options.guardsTmpRoots))
    let outcome: GuardsRefresh.Outcome
    if case .found(let f) = found {
      let r = probe.guardsRefresh(command: f.command, env: GuardsRefresh.childEnv(home: options.home, talosHome: talosAppHome))
      outcome = GuardsRefresh.parse(status: r.status, timedOut: r.timedOut, stdout: r.stdout)
    } else {
      outcome = .failed("talos-app not found")
    }
    guard let report = GuardsRefresh.report(outcome) else { return }
    audit(report.event, report.fields)
    if report.tellOwner { tellNotUpdated() }
  }

  /// One sentence for every reason, so it is said once per run of the app.
  private func tellNotUpdated() {
    guard !guardsRefresh.failureTold else { return }
    guardsRefresh.failureTold = postToPhone { _ in GuardsRefresh.notUpdatedLine }
  }

  /// The agent folder's own `.claude/settings.json` and `settings.local.json` load into Main too. A guard hook an older install left there
  /// that names a bun or checkout that is gone denies every tool call for good, and nothing else in the app reads those two files.
  /// Read-only: the hook is named (audit row, one phone line per set of hooks); the update removes it (`talos-app repair-agent-folder`).
  func checkFolderHooks() {
    let dir = config.expandedAgentDir(home: options.home)
    let stale = AgentFolderHooks.stale(
      agentDir: dir, read: { self.probe.readFile($0) }, isExecutable: { self.probe.isExecutable($0) },
      exists: { FileManager.default.fileExists(atPath: $0) })
    guard !stale.isEmpty else {
      guardsRefresh.folderHooksTold = nil
      return
    }
    let key = AgentFolderHooks.key(stale)
    guard guardsRefresh.folderHooksTold != key else { return }
    guardsRefresh.folderHooksTold = key
    audit("folder_hook_stale", ["files": Array(Set(stale.map(\.file))).sorted().joined(separator: ","), "count": "\(stale.count)"])
    _ = postToPhone { _ in AgentFolderHooks.line(stale) }
  }

  /// The bun a refresh runs with now: the first of the fixed list that is an executable file, by its real path.
  func chosenBun() -> String? {
    GuardsRefresh.chooseBun(
      options.guardsBunCandidates ?? GuardsRefresh.bunCandidates(home: options.home), isExecutable: { probe.isExecutable($0) },
      realPath: { Self.realPath($0) })
  }

  /// Folders no pin may be in: the Talos home, the agent folder, each thread's own folder (config.json), and the temp folders.
  func sessionFolders() -> [String] {
    GuardsRefresh.sessionFolders(
      talosHome: talosAppHome, agentDir: config.expandedAgentDir(home: options.home), configJSON: probe.readFile(talosAppHome + "/config.json"),
      tmpRoots: options.guardsTmpRoots, realPath: { Self.realPath($0) })
  }

  private func runGuardsRefresh(_ settings: Data) -> GuardsRefresh.Outcome {
    let resolved = GuardsRefresh.resolveCommand(
      settings: settings, bunCandidates: options.guardsBunCandidates ?? GuardsRefresh.bunCandidates(home: options.home),
      unsafeRoots: sessionFolders(), isExecutable: { probe.isExecutable($0) }, realPath: { Self.realPath($0) },
      fileExists: { FileManager.default.fileExists(atPath: $0) })
    switch resolved {
    case .failed(let why): return .failed(why)
    case .command(let command):
      let r = probe.guardsRefresh(command: command, env: GuardsRefresh.childEnv(home: options.home, talosHome: talosAppHome))
      return GuardsRefresh.parse(status: r.status, timedOut: r.timedOut, stdout: r.stdout)
    }
  }

  static func realPath(_ p: String) -> String? {
    guard let r = realpath(p, nil) else { return nil }
    defer { free(r) }
    return String(cString: r)
  }

  /// Every few seconds while Main runs under the guards: the bun and cli.ts its launch file's hook names. Gone (a `brew upgrade bun`
  /// removed the old version), the hook denies every guarded call (it fails closed), so Main is useless until it restarts: one audit
  /// row, one line to the owner, and a restart of Main the moment nobody is typing and the restart check says it would come back (the
  /// check `restart_main` uses), once per pin. The start that follows refreshes the guards onto the bun found now.
  func guardHookTick(_ now: Double) {
    guard case .running = phase, holdsSessionLock, !ownerStopped else { return }
    if let at = guardsRefresh.goneCheckedAt, now - at < timings.restartCheckEvery { return }
    guardsRefresh.goneCheckedAt = now
    checkFolderHooks()
    let launch = probe.readFile(GuardsSettings.mainLaunchPath(talosHome: talosAppHome))
    guard let pins = GuardsRefresh.pins(settings: launch) else { return }
    let own = GuardsRefresh.isOwnCheck(settings: launch)
    if own, chosenBun() != nil, FileManager.default.fileExists(atPath: pins.cli) { return }  // its hook runs with the bun found now
    guard !probe.isExecutable(pins.bun) || !FileManager.default.fileExists(atPath: pins.cli) else { return }
    let pin = pins.bun + "|" + pins.cli
    if guardsRefresh.goneFor != pin {
      guardsRefresh.goneFor = pin
      guardsRefresh.goneTold = false
      guardsRefresh.goneRestarted = false
      audit("guard_hook_gone", ["session": "main", "was": pin])
    }
    if !guardsRefresh.goneTold { guardsRefresh.goneTold = postToPhone { _ in own ? GuardsRefresh.ownCheckGoneLine : GuardsRefresh.mainHookGoneLine } }
    guard !guardsRefresh.goneRestarted else { return }
    // a restart that could not re-pin would only stop Main again: wait for a bun to be found
    guard chosenBun() != nil else { return }
    guard !clientsMayBeTyping() else { return }
    guard restartCheckVerdict(now).willReturn else { return }
    guardsRefresh.goneRestarted = true
    audit("guard_hook_restart", ["session": "main"])
    restartCold()
  }
}
