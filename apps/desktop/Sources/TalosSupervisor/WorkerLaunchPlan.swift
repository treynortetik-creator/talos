import Foundation
import TalosDesktopCore

/// A thread session's launch, as the start builds it and as the update check's dry plan works it out (restart on update, the Linux
/// twin is workers-wiring.ts `plan({dry})`). Both build the spec through `specInputs` and hash it through `launchSpecHash`, so the hash
/// a dry plan gives is the one a start records. Split out of `WorkerManager` to keep that file under the size limit.
extension WorkerManager {
  /// Any value for the dry plan's nonce: the spec never holds it.
  static let dryNonce = String(repeating: "0", count: 32)

  /// What a dry plan says: the start would be refused (and why), or it would run with this spec hash (nil: none could be made).
  enum DryPlan: Equatable {
    case refused(String)
    case hash(String?)
  }

  /// The same, with the spec kept whole (the update check compares it with the launch record in more than one way).
  enum DryDetail {
    case refused(String)
    /// `instructions`: the start's `instructions_hash` (nil in the agent folder).
    case spec(LaunchSpecHash.Parts, instructions: String?)
  }

  /// `WorkerSpec.Inputs` for a start of `id` in `cwd`, the same for a real start and a dry plan.
  func specInputs(
    _ id: String, _ s: ThreadSessionSettings, cwd: String, parent: String?, hook: WorkerHook.Installed, main: MainOwnSettings.Ceiling,
    plan: WorkerMcp.Plan?, mcpConfigPath: String?, sessionId: String, resume: Bool, nonce: String, base: [String: String],
    threadFence: Bool, osSandbox: OsSandbox.Pieces? = nil, resumeCutTurn: Bool = false, autoMemory: MainAutoMemory? = nil,
    autoContinueAtLimit: Bool = AutoContinueAtLimit.defaultOn
  ) -> WorkerSpec.Inputs {
    let claudeDir = WorkerMcp.claudeDir(home: options.home, env: base)
    var i = WorkerSpec.Inputs(
      threadId: id, claudePath: options.claudePath, baseEnv: base, talosHome: options.talosHome,
      agentDir: options.agentDir, permissionHook: hook, cwd: cwd, model: s.model, effort: s.effort,
      permissionFlag: main.noBypass ? nil : options.permissionFlag,
      sessionId: sessionId, resume: resume, nonce: nonce, preamble: preamble(id, folder: cwd, memory: s.memory, project: s.project, locked: osSandbox == nil),
      mcpConfigPath: plan == nil ? mcpConfigPath : nil, mcp: plan,
      mainMcpServers: WorkerMcp.visibleNames(
        cwd: options.agentDir, home: options.home, claudeDir: claudeDir, configDirSet: WorkerMcp.configDirSet(env: base)),
      mainDenyRules: main.denyRules, mainArgs: main.permissionArgs,
      mainDefaultMode: main.defaultMode, parentCwd: parent, otherFolders: threadFolders ?? [])
    i.threadFence = threadFence
    i.osSandbox = osSandbox
    i.resumeCutTurn = resumeCutTurn
    i.compactWindow = s.compactWindow
    i.memory = s.memory
    i.project = s.project
    i.autoMemory = autoMemory
    i.autoContinueAtLimit = autoContinueAtLimit
    // the thread's granted Always allow rules, read now (the dry plan too, so both hash the same settings)
    i.alwaysAllow = WorkerAlwaysRules.rules(talosHome: options.talosHome, threadId: id)
    return i
  }

  /// The developer thread fence for one start, read from config.json again each time (never the last good read: a file that cannot
  /// be read keeps the fence on). A real start that finds it off says so in the audit log, once per start; a dry plan says nothing.
  func threadFenceForStart(_ id: String, dry: Bool) -> Bool {
    let on = WorkerFence.threadFenceOn(configJSON: FileManager.default.contents(atPath: configJson))
    if !on, !dry { audit("worker_thread_fence_off thread=\(id)") }
    return on
  }

  /// The "continue at the usage limit" switch for one start, read from config.json again each time (`AutoContinueAtLimit`).
  func autoContinueForStart() -> Bool { AutoContinueAtLimit.on(configJSON: FileManager.default.contents(atPath: configJson)) }

  /// Main's auto-memory for one start (`MainAutoMemory`, the twin of workers-wiring.ts `workerMemory`). One audit line at a real start
  /// when it cannot be told (`worker_memory_dir_unknown`; the worker then gets `autoMemoryEnabled` false, no private second memory) or when the folder has no MEMORY.md
  /// (`worker_memory_dir_empty`); a dry plan says nothing.
  func memoryForStart(_ id: String, base: [String: String], dry: Bool) -> MainAutoMemory? {
    // with no arguments recorded, main's are just its permission flag (as `mainCeiling`)
    let args = options.mainArgs.isEmpty ? (options.permissionFlag.map { [$0] } ?? []) : options.mainArgs
    let m = MainAutoMemory.resolve(
      claudeDir: WorkerMcp.claudeDir(home: options.home, env: base), agentDir: options.agentDir, home: options.home, args: args, env: base)
    if !dry {
      if m == nil {
        audit("worker_memory_dir_unknown thread=\(id)")
      } else if let dir = m?.directory, !FileManager.default.fileExists(atPath: dir + "/MEMORY.md") {
        audit("worker_memory_dir_empty thread=\(id)")
      }
    }
    return m
  }

  /// The opt-in OS sandbox for one start, read from config.json again each time: nil while the switch is off, else the preflight's refusal or
  /// the pieces. A config.json that exists and cannot be read keeps the state of the last good reading, off when there was none (audited; a lock kept on is told once per run). A dry plan writes nothing and
  /// says nothing. `start` runs it again right before the tmux call (the TypeScript twin is PtyLaunch.beforeStart / workers-wiring).
  func osSandboxForStart(_ id: String, cwd: String, base: [String: String], dry: Bool) -> OsSandbox.Prepared? {
    switch OsSandbox.switchState(talosHome: options.talosHome, onNotRecorded: { if !dry { self.audit("os_sandbox_record_failed thread=\(id) why=the lock is on but could not be written down as the last good reading") } }) {
    case .off: return nil
    case .unreadable(let why, let keptOn):
      // an unreadable config.json keeps the state of the last good reading, off when there was none (the TypeScript side's rule); a lock kept on is said once
      if !dry {
        audit("os_sandbox_config_unreadable thread=\(id) lock=\(keptOn ? "kept on" : "kept off") why=\(why)")
        // no "the lock stays on" note here: with the lock kept on, the unreadable config.json refuses this start with its own line
        // (the session check cannot tell which sessions run), and the TypeScript side attaches that note only to a start that goes ahead
      }
      if !keptOn { return nil }
    case .on: break
    }
    // a thread outside the agent folder loads the owner's settings only (the worker spec's user-only setting sources)
    let own = WorkerSpec.folderKey(cwd) != WorkerSpec.folderKey(options.agentDir)
    return OsSandboxLaunch.prepare(
      talosHome: options.talosHome, home: options.home, folder: cwd, claudeDir: WorkerMcp.claudeDir(home: options.home, env: base), env: base,
      loadsProject: !own, dry: dry, agentDir: options.agentDir, writableRoots: options.sandboxWritableRoots, tmpRoots: options.sandboxTmpRoots ?? GuardsRefresh.tmpRoots, audit: { audit("\($0) thread=\(id) why=\($1["why"] ?? "")") })
  }

  /// The last step before a thread session's process starts: the sandbox's whole check again, nothing written (a second name made since the first
  /// check refuses it). True when it refused: the launch script is removed and the start has failed with the line.
  func sandboxRefusedAtSpawn(_ id: String, cwd: String, base: [String: String], launch: String, mcp: WorkerMcp.Plan?) -> Bool {
    var refusal: String?
    switch osSandboxForStart(id, cwd: cwd, base: base, dry: true) {
    case .refused(let why)?: refusal = why
    case .ready?:
      // the lock is on: the locked MCP file must still be the one that was planned, with one name (and so must the launcher)
      refusal = mcp.flatMap { $0.locked ? OsSandboxMcp.recheck(file: $0.configPath, bytes: $0.configJSON, talosHome: options.talosHome) : nil }
    case nil: break
    }
    guard let why = refusal else { return false }
    unlink(launch)
    fail(id, "start_failed", why)
    return true
  }

  /// What the MCP part of one start decides.
  enum McpStart {
    case refused(String)
    case plan(WorkerMcp.Plan?)
  }

  /// The thread's MCP plan for one start. With the extra lock on (`locked`) it is always Talos's own locked file, hardened, whether or not the thread has
  /// a list (OsSandboxMcp.planThread). With it off, a list gets the generated file as before and no list gets none: the file an earlier start made
  /// (it holds server credentials) is removed, and so is a locked one an earlier locked start left. A dry plan writes and removes nothing.
  func mcpForStart(_ id: String, _ s: ThreadSessionSettings, cwd: String, base: [String: String], locked: Bool, dry: Bool) -> McpStart {
    let claudeDir = WorkerMcp.claudeDir(home: options.home, env: base)
    if locked {
      // a thread outside the agent folder loads the owner's settings only (the worker spec's user-only setting sources)
      let own = WorkerSpec.folderKey(cwd) != WorkerSpec.folderKey(options.agentDir)
      let input = OsSandboxMcp.ThreadInput(
        // `folders`: every thread's and session's folder, where another session can write (the agent folder is added by the plan)
        context: .init(
          talosHome: options.talosHome, userHome: options.home, folder: cwd, env: base, writableRoots: options.sandboxWritableRoots, folders: threadFolders ?? []),
        agentDir: options.agentDir, claudeDir: claudeDir,
        threadId: id, allow: s.mcpAllow, loadsProject: !own, trusted: OsSandboxLaunch.recordedBridge(talosHome: options.talosHome, home: options.home, tmpRoots: options.sandboxTmpRoots ?? GuardsRefresh.tmpRoots), managedDir: options.managedDir)
      switch OsSandboxMcp.planThread(input, dry: dry) {
      case .refused(let why): return .refused(why)
      case .plan(let p): return .plan(p)
      }
    }
    if !dry { unlink(OsSandboxMcp.workerPath(talosHome: options.talosHome, threadId: id)) }
    guard let allow = s.mcpAllow else {
      if !dry, let why = removeListConfig(id) { return .refused(why) }
      return .plan(nil)
    }
    let plan = WorkerMcp.plan(
      allow: allow, agentDir: options.agentDir, cwd: cwd, home: options.home, claudeDir: claudeDir, talosHome: options.talosHome, threadId: id,
      configDirSet: WorkerMcp.configDirSet(env: base),
      nyx: .init(trusted: OsSandboxLaunch.recordedBridge(talosHome: options.talosHome, home: options.home, tmpRoots: options.sandboxTmpRoots ?? GuardsRefresh.tmpRoots), writable: options.sandboxWritableRoots))
    return plan == nil ? .refused("the MCP list needs a talos-app server in the agent folder's .mcp.json") : .plan(plan)
  }

  /// Servers the lock left out of a thread's file: audited, and told once per run per set of names (as Main's are, and shared with Main's), with a list or without.
  func noteLockedLeftOut(_ id: String, _ plan: WorkerMcp.Plan?) {
    guard let plan, plan.locked, !plan.leftOut.isEmpty else { return }
    let names = plan.leftOut.map { $0.name }
    audit("mcp_left_out thread=\(id) servers=\(names.joined(separator: ", "))")
    if OsSandboxLaunch.firstLeftOut(talosHome: options.talosHome, names: names) {
      tell(id, slot: \.lockNote, kind: "mcp left out", OsSandboxMcp.leftOutLine(plan.leftOut))
    }
  }

  /// With the extra lock on, a thread's stored Always allow rules that name a path for Edit, Write, MultiEdit or NotebookEdit are left out of its
  /// settings (WorkerSpec): the owner is told once per run (shared with Main's), audited each time.
  func noteLockedPathEditRules(_ id: String, locked: Bool) {
    guard locked else { return }
    let stored = WorkerAlwaysRules.rules(talosHome: options.talosHome, threadId: id)
    guard GuardsSettings.lockedAlwaysRules(stored, lockOn: true).count < stored.count else { return }
    audit("path_edit_rules_off thread=\(id)")
    if OsSandboxLaunch.firstTold(talosHome: options.talosHome, line: GuardsSettings.pathEditOffLine) {
      tell(id, slot: \.lockNote, kind: "path edit rules off", GuardsSettings.pathEditOffLine)
    }
  }

  /// Writes the plan's file: a locked one 0600 in the Talos home's `guards` folder (no link on the way), and the readable copy an earlier start
  /// without the lock may have left is removed; any other by `WorkerMcp.write`.
  func writeMcpPlan(_ plan: WorkerMcp.Plan, _ id: String) throws {
    guard plan.locked else { return try WorkerMcp.write(plan) }
    try OsSandboxMcp.writeLockedFile(plan.configPath, plan.configJSON, top: options.talosHome)
    OsSandboxLaunch.runAfterMcpWrite(home: options.talosHome)
    if let why = removeListConfig(id) { throw OsSandboxMcp.Failure(message: why) }
  }

  /// The files of a launch's spec, each by the exact bytes the start writes for the session: its settings (the guards, the fence's
  /// deny rules and the inlined status-line recorder are all in them), the MCP config it is given, the permission hook and its helper
  /// as copied, and the launch config's env (`desktop.json` `env`, which arrives folded into the login environment and so is never in
  /// `env`). The system prompt rides in argv (`--append-system-prompt`). The nonce file is never one of them.
  func launchSpecFiles(spec: WorkerSpec, plan: WorkerMcp.Plan?, talosOnly: Data?, hook: WorkerHook.Installed) -> [String: Data?] {
    var files: [String: Data?] = [
      "settings.json": Data(spec.settingsJSON.utf8),
      "mcp.json": plan?.configJSON ?? talosOnly,
      // a session in the agent folder with no list loads that folder's talos-app entry itself, as written there (Linux's `agent-mcp.json`)
      "agent-mcp.json": plan == nil && !spec.foldersSettingsOff ? talosMcpBytes() : nil,
      "permission-hook": hook.hookBytes,
      "permission-hook-helper": hook.helperBytes,
      "launch-env": (try? JCS.text(.strings(updateRestart.launchEnv?() ?? [:]))).map { Data($0.utf8) },
    ]
    // the thread-state hook's files as staged: a release that changes them restarts sessions for it too
    for (name, bytes) in WorkerHook.stateLaunchFiles(hook) { files[name] = bytes }
    // a release that changes what a project's commands may open restarts its session
    if let l = spec.projectLock { files["project-lock"] = Data((l.rules + l.script).utf8) }
    return files
  }

  /// Writes the lock of a project's commands and tries it: one that does not hold on this Mac refuses the start.
  func writeProjectLock(_ lock: ProjectLock?) throws {
    guard let lock else { return }
    try lock.write()
    let r = ProcessRunner.run([ProjectLock.sandbox] + lock.tryArguments, env: ["PATH": "/usr/bin:/bin"])
    if r.out != ProjectLock.holds { throw WorkerSpec.BuildError.projectLockOpen }
  }

  /// A built spec's parts (`spec_hash` is their hash, never a reason to refuse the start when it cannot be made).
  func launchSpecParts(spec: WorkerSpec, plan: WorkerMcp.Plan?, talosOnly: Data?, hook: WorkerHook.Installed, base: [String: String])
    -> LaunchSpecHash.Parts
  {
    .init(
      argv: spec.argv, env: spec.env, baseEnv: base, files: launchSpecFiles(spec: spec, plan: plan, talosOnly: talosOnly, hook: hook),
      token: spec.promptToken)
  }

  /// `instructions_hash` for a built spec: only for a session outside the agent folder, whose instruction files the start hands it.
  /// In the agent folder the session loads that folder's files itself: they are never hashed, so it never reads as "instructions changed".
  static func instructionsHash(_ spec: WorkerSpec, _ parts: LaunchSpecHash.Parts) -> String? {
    spec.foldersSettingsOff ? parts.instructionsHash : nil
  }

  /// The `--mcp-config` for a folder outside the agent folder (`mcpConfig`), worked out and not written: where it goes and its bytes.
  func talosOnlyMcp(_ id: String, cwd: String) -> (path: String, bytes: Data)? {
    guard cwd != options.agentDir, let out = talosMcpBytes() else { return nil }
    return (dir(id) + "/mcp.json", out)
  }

  /// The agent folder's `talos-app` server entry, cleaned (`WorkerSpec.cleanMcpEntry`), as sorted JSON; nil when there is none.
  func talosMcpBytes() -> Data? {
    guard let d = FileManager.default.contents(atPath: options.agentDir + "/.mcp.json"),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
      let servers = root["mcpServers"] as? [String: Any], let talos = servers["talos-app"] as? [String: Any]
    else { return nil }
    return try? JSONSerialization.data(withJSONObject: ["mcpServers": ["talos-app": WorkerSpec.cleanMcpEntry(talos)]], options: [.sortedKeys])
  }

  /// The spec a start of this running session would launch now, and its hash, with nothing written: no folder made, nothing copied,
  /// no file removed, nothing audited, no line told and no state changed. It runs the real start's read-only checks, so a start the
  /// real one would refuse is refused here too (and the session is then left as it is).
  func dryPlan(_ id: String, _ s: ThreadSessionSettings) -> DryPlan {
    switch dryPlanDetail(id, s) {
    case .refused(let why): return .refused(why)
    case .spec(let parts, _): return .hash(parts.hash)
    }
  }

  /// `dryPlan`, with the spec's parts.
  func dryPlanDetail(_ id: String, _ s: ThreadSessionSettings) -> DryDetail {
    guard let entry = rt[id]?.entry, let sessionId = entry.session_id else { return .refused("no conversation to resume") }
    if let mode = mainNarrowedMode() { return .refused(MainNarrowed.detail(mode)) }
    if options.threadsHeld { return .refused("a saved launch change waits for the owner's confirmation") }
    guard let source = options.permissionHook else { return .refused(WorkerHook.noBundledHook) }
    if let why = s.sub?.refusal { return .refused(why) }
    if let why = unreadFolderRefusal(id, s) { return .refused(why) }
    // the folder, as `startFolder` resolves it, made nowhere: a sub-thread's own folder must already be there
    var wanted = s.cwd ?? options.agentDir
    var parent: String?
    if let sub = s.sub, !sub.shares {
      guard sub.ownCwd, let p = sub.parentCwd else { return .refused("sub-thread folder: it has none of its own inside its parent's") }
      if p != options.agentDir, let why = WorkerSpec.folderProblem(p, home: options.home, talosHome: options.talosHome) {
        return .refused("sub-thread folder: the parent's folder: \(why)")
      }
      if let why = SubThreadFolder.problem(cwd: wanted, parentCwd: p) { return .refused("sub-thread folder: \(why)") }
      wanted = realpath(wanted, nil).map { r in
        defer { free(r) }
        return String(cString: r)
      } ?? wanted
      parent = p
    }
    let cwd = realpath(wanted, nil).map { r in
      defer { free(r) }
      return String(cString: r)
    } ?? wanted
    if wanted != options.agentDir {
      for path in [wanted, cwd] {
        if let why = WorkerSpec.folderProblem(path, home: options.home, talosHome: options.talosHome) { return .refused("thread folder: \(why)") }
      }
    }
    if let why = folderProblem(cwd) { return .refused(why) }
    let own = readMainOwnSettings()
    if case .unreadable = own { return .refused("main's own settings cannot be read") }
    let base = baseEnv()
    let hook: WorkerHook.Installed
    switch WorkerHook.install(
      talosHome: options.talosHome, source: source, path: base["PATH"], fenced: [options.agentDir, cwd], python: pythonRules(threadFolders ?? []),
      dry: true)
    {
    case .installed(let h, _): hook = h
    case .problem(let why): return .refused(why)
    }
    let claudeDir = WorkerMcp.claudeDir(home: options.home, env: base)
    let main = mainCeiling(own, claudeDir: claudeDir, quiet: true)
    let sandbox = osSandboxForStart(id, cwd: cwd, base: base, dry: true)
    if case .refused(let why)? = sandbox { return .refused(why) }
    var plan: WorkerMcp.Plan?
    switch mcpForStart(id, s, cwd: cwd, base: base, locked: sandbox != nil, dry: true) {
    case .refused(let why): return .refused(why)
    case .plan(let p): plan = p
    }
    let talosOnly = plan == nil ? talosOnlyMcp(id, cwd: cwd) : nil
    do {
      let spec = try WorkerSpec.build(
        specInputs(
          id, s, cwd: cwd, parent: parent, hook: hook, main: main, plan: plan, mcpConfigPath: talosOnly?.path, sessionId: sessionId,
          resume: true, nonce: Self.dryNonce, base: base, threadFence: threadFenceForStart(id, dry: true), osSandbox: sandbox?.pieces,
          autoMemory: memoryForStart(id, base: base, dry: true), autoContinueAtLimit: autoContinueForStart()))
      let parts = launchSpecParts(spec: spec, plan: plan, talosOnly: talosOnly?.bytes, hook: hook, base: base)
      return .spec(parts, instructions: Self.instructionsHash(spec, parts))
    } catch {
      return .refused("\(error)")
    }
  }
}
