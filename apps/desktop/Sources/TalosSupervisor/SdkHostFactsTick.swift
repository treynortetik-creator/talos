import Foundation
import TalosDesktopCore

/// Hands the bridge's SDK host its three facts (`SdkHostFacts`, TalosDesktopCore): written at every start of Main, and the seal check again
/// every `every` seconds from the supervisor's tick, so the flag's timestamp stays fresh (the bridge reads older than 120 s as not ok).
extension Supervisor {
  static let sdkFactsEvery: TimeInterval = 10
  /// How many requested folders are kept for the run (the oldest goes first).
  static let sdkFactsRequestedMax = 32

  /// `env`/`cwd`: Main's launch environment and folder, kept for the ticks after (a tick never asks the login shell).
  /// `launched`: the environment is the one a pane was just started with (kept as `mainRuntime.paneEnv`, what a switch to the SDK compares).
  func publishSdkHostFacts(env: [String: String], cwd: String, launched: Bool = false) {
    if launched { mainRuntime.paneEnv = env }
    sdkFactsWithdrawn.set(false)
    sdkFactsInput = (env, cwd)
    runSdkHostFacts()
  }

  /// A clean quit: the flag goes now and no tick writes it again (a start of Main after this one publishes again). Safe from any thread: it
  /// never waits for the supervisor's queue, which a tick can hold for many seconds, and a quit has a time limit.
  public func withdrawSdkHostFacts() {
    let seal = SdkHostFacts.sealPath(talosHome: talosAppHome)
    sdkFactsWithdrawn.setAndRun(true) { unlink(seal) }  // the seal write takes the same lock (SealGate): one or the other goes first, never both
  }

  /// `now`: the tick's monotonic clock. A wall clock that is set, or a clock that steps back, must not hold the flag still: a step back
  /// counts as time passed.
  func sdkHostFactsTick(_ now: Double) {
    guard sdkFactsInput != nil else { return }
    if let at = sdkFactsAt, now >= at, now - at < Self.sdkFactsEvery { return }
    runSdkHostFacts()
  }

  /// The folders the config gives the dedicated threads: every thread's own, and the SDK threads' (a thread with no folder works in the agent folder).
  /// Real paths; empty lists when config.json cannot be read.
  func sdkConfigFolders() -> (all: [String], sdk: [String]) {
    let agent = Self.realPath(config.expandedAgentDir(home: options.home)) ?? config.expandedAgentDir(home: options.home)
    guard let d = probe.readFile(talosAppHome + "/config.json") else { return ([], []) }
    var all: [String] = [], sdk: [String] = []
    let parsed = DedicatedSettings.parse(d, sdkDefault: SdkDefault.read(probe.readFile(options.configPath)))  // the file, like the bridge: a hand edit counts at once
    for t in Array(parsed.threads.values) + Array(parsed.sdkThreads.values) {
      let folder = t.cwd.map { Self.realPath($0) ?? $0 } ?? agent
      all.append(folder)
      if t.runtimeSdk { sdk.append(folder) }
    }
    return (Array(Set(all)).sorted(), Array(Set(sdk)).sorted())
  }

  /// Why the app's permission hook cannot be trusted, nil when it can: the check a CLI thread's start makes (`WorkerHook.problem`), with the agent
  /// folder and the SDK threads' folders fenced (the app may not sit in one), the python3 on the login PATH, and the hook's own folder.
  func sdkHostHookProblem(env: [String: String]) -> String? {
    guard let source = options.sdkHostHook else { return WorkerHook.noBundledHook }
    let agent = Self.realPath(config.expandedAgentDir(home: options.home)) ?? config.expandedAgentDir(home: options.home)
    let folders = sdkConfigFolders()
    return WorkerHook.problem(
      source: source, path: env["PATH"], talosHome: talosAppHome, fenced: [agent] + folders.sdk,
      python: WorkerHook.PythonRules(folders: folders.all, home: options.home, appHome: talosAppHome))
  }

  /// The folders the facts are made for: Main's agent folder, each SDK thread's folder (config.json), and the ones the bridge asked for. A folder that
  /// cannot be resolved (it is not there) is left out and said in `why/<h>`.
  private func sdkHostFolders(agent: String) -> (folders: [SdkHostFacts.Folder], unresolved: [(folder: String, why: String)]) {
    var seen: Set<String> = [], out = [SdkHostFacts.Folder(path: agent, isMain: true)], unresolved: [(folder: String, why: String)] = []
    seen.insert(agent)
    for raw in sdkConfigFolders().sdk + sdkFactsRequested {
      guard let real = Self.realPath(raw) else {
        unresolved.append((raw, "the folder is not there"))
        continue
      }
      if seen.insert(real).inserted { out.append(.init(path: real)) }
    }
    return (out, unresolved)
  }

  /// Every tick: the folders the bridge asked for (`sdk-host-requests/`). Each accepted one is kept for the run and gets its profile at once.
  func sdkHostRequestsTick() {
    guard sdkFactsInput != nil, !sdkFactsWithdrawn.value else { return }
    let asked = SdkHostFacts.takeRequests(talosHome: talosAppHome)
    guard !asked.isEmpty else { return }
    for f in asked where !sdkFactsRequested.contains(f) {
      sdkFactsRequested.append(f)
      if sdkFactsRequested.count > Self.sdkFactsRequestedMax { sdkFactsRequested.removeFirst() }
    }
    runSdkHostFacts()
  }

  private func runSdkHostFacts() {
    guard let input = sdkFactsInput, !sdkFactsWithdrawn.value else { return }
    sdkFactsAt = clock.now()
    let home = talosAppHome
    let hookProblem = sdkHostHookProblem(env: input.env)
    let agent = Self.realPath(input.cwd) ?? input.cwd
    let (folders, unresolved) = sdkHostFolders(agent: agent)
    let claudeDir = WorkerMcp.claudeDir(home: options.home, env: input.env)
    // Check every pass and withdraw immediately on failure. Only the timestamp can stand for a minute
    // (readers expire it after two). AtomicFile.keep still repairs missing or altered bytes.
    let now = Date(timeIntervalSince1970: options.wallClock() / 1000)
    let stamp = sdkSealStamp.flatMap { (0.0..<60.0).contains(now.timeIntervalSince($0)) ? $0 : nil } ?? now
    let outcome = SdkHostFacts.refresh(
      talosHome: home, loginEnv: input.env, lockOn: OsSandbox.switchState(talosHome: home).isOn, folders: folders,
      prepare: { f in
        // the arguments a CLI thread in this folder is started with (WorkerManager.osSandboxForStart): a thread outside the agent folder loads the
        // owner's settings only; Main's folder loads the project's too
        OsSandboxLaunch.prepare(
          talosHome: home, home: self.options.home, folder: f.path, claudeDir: claudeDir, env: input.env,
          loadsProject: WorkerSpec.folderKey(f.path) == WorkerSpec.folderKey(agent), dry: true,
          writableRoots: self.options.sandboxWritableRoots, tmpRoots: self.options.sandboxTmpRoots ?? GuardsRefresh.tmpRoots, audit: { _, _ in })
      }, hookProblem: hookProblem, unresolved: unresolved, now: stamp,
      seal: .init(exclusive: { [flag = sdkFactsWithdrawn] body in flag.locked(body) }, beforeSeal: { [hook = options.sdkFactsBeforeSeal] in hook?() }))
    sdkSealStamp = outcome.withheld == nil ? stamp : nil
    for row in sdkFactsReported.lines(outcome) { audit(row.event, row.why.isEmpty ? [:] : ["why": row.why]) }
  }
}

/// A flag two threads read and write.
final class LockedFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var v = false
  var value: Bool { lock.withLock { v } }
  func set(_ x: Bool) { lock.withLock { v = x } }
  /// Runs `body` holding the lock, with the flag's value: nothing can set the flag (or run another body) meanwhile.
  func locked(_ body: (Bool) -> Void) { lock.withLock { body(v) } }
  /// Sets the flag and runs `body` in the same locked step.
  func setAndRun(_ x: Bool, _ body: () -> Void) { lock.withLock { v = x; body() } }
}
