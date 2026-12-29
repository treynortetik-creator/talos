import Foundation
import TalosDesktopCore
import TalosSupervisor

/// The checklist's Agent folder row: Create, Adopt or Choose. Each ends the same way: the folder is on disk, then
/// `desktop.json` names it (the last step, so an app that quits half way leaves nothing to undo), then the session starts if
/// Claude is signed in. Nothing here deletes; every refusal says why and leaves the folder as it was.
@MainActor
final class AgentFolderFlow: ObservableObject {
  enum Step: Equatable {
    case idle
    case working(String)
    /// Adopt's card: what would change, from `talos-app adopt --dry-run`. Connect or Cancel.
    case confirmAdopt(dir: String, plan: String, repoint: Bool)
    /// Adopt found a talos-app server that runs another clone: replace it, or leave it.
    case confirmRepoint(dir: String, why: String)
    /// A kit 1.x folder: the update path, shown and run (as a preview) only on yes.
    case offerUpgrade(dir: String, version: String, command: String, note: String)
    /// A prebuilt app's recorded clone that the owner has not said yes to: shown with its path; Use this clone or Cancel. The yes
    /// binds this path: if the record names another one by then, nothing runs.
    case confirmClone(clone: String, then: CloneAction)
    /// The Talos code is being fetched for this app (`ensureCheckout`): each step with how it stands, errors included.
    case provisioning([ProvisionLine])
    /// The fetch stopped at a step; Retry runs it again (a finished clone is kept and reused).
    case provisionFailed([ProvisionLine], message: String)
    case done(String)
    case failed(String)
    /// Setup stopped for a reason that has its own words and buttons (`SetupFailure`): the folder needs updating, the folder was refused,
    /// the version check failed. The raw words of the installer went to the setup log.
    case stopped(SetupFailure)
  }

  struct ProvisionLine: Equatable, Sendable {
    var step: CloneProvisioner.Step
    /// nil: not reached yet.
    var state: CloneProvisioner.State?
  }

  /// What the owner pressed that needed the clone, to run once the clone card is answered.
  enum CloneAction: Equatable { case create, adopt, choose, acceptOnly }

  /// Where the installer says how far Claude's download is, and who hears it.
  final class ClaudeLoads: @unchecked Sendable {
    private let lock = NSLock()
    private var hears: (@Sendable (ClaudeLoad?) -> Void)?
    func listen(_ f: @escaping @Sendable (ClaudeLoad?) -> Void) { lock.withLock { hears = f } }
    func tell(_ l: ClaudeLoad?) {
      lock.withLock { () -> (@Sendable (ClaudeLoad?) -> Void)? in
        turn.heard(l, now: ProcessInfo.processInfo.systemUptime)
        return hears
      }?(l)
    }

    // Claude has the line to itself first: the person signs in while the rest loads (`CloneProvisioner.Config.claudeFirst`).
    private var turn = ClaudeLoad.Turn()
    func began() { lock.withLock { turn.began(now: ProcessInfo.processInfo.systemUptime) } }
    func over() { lock.withLock { turn.over() } }
    /// Blocks while Claude has its turn.
    func waitForClaude() {
      while lock.withLock({ turn.goesOn(now: ProcessInfo.processInfo.systemUptime) }) { usleep(200_000) }
    }
  }

  /// What the flow needs from the world. The defaults are the app's own; tests hand in a scratch clone and environment.
  struct Deps: Sendable {
    /// The clone this Talos was built from (`build-app.sh` stamps it, inside the app's signature). It holds install.sh, the bridge
    /// and the mod. A prebuilt app has none: then `recordedRoot`.
    var repoRoot: @Sendable () -> String? = { Bundle.main.object(forInfoDictionaryKey: "TalosCheckout") as? String }
    /// The clone `install.sh --from-release` recorded, read fresh each time. Any program of the owner's can write the record, so it
    /// is judged (`AgentFolderSetup.recordedCloneProblem`) and the owner confirms it before it is used.
    var recordedRoot: @Sendable () -> String? = { AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: NSHomeDirectory()))?.clone }
    /// The record file to hold to the ownership rule. nil: the one `recordedRoot` read (the new folder's, else the old one's).
    var recordFile: String? = nil
    /// The commit this Talos was released from (stamped in the signed app). nil in a development build: then no commit is held against.
    var expectedCommit: @Sendable () -> String? = { Bundle.main.object(forInfoDictionaryKey: "TalosSourceCommit") as? String }
    /// Moves an unusable clone out of the way (never deletes it) so a fresh copy can take its place: the new path, nil when it did not move.
    var moveAside: @Sendable (String, String) -> String? = { from, to in
      (try? FileManager.default.moveItem(atPath: from, toPath: to)) == nil ? nil : to
    }
    /// The repair's own check that an updated folder's entry launches (`talos-app repair-agent-folder <dir> --json`). nil: the clone's CLI through bun.
    var verifyRepair: (@Sendable (_ repo: String, _ dir: String, _ env: [String: String]) -> RepairReport?)? = nil
    /// What fetches the Talos code when there is no stamped clone and no record. nil config: nothing can be fetched.
    var provision: @Sendable () -> CloneProvisioner.Config? = {
      let home = NSHomeDirectory()
      let env = MacProxy.adding(
        to: LoginShellEnv.build(shellEnv: LiveSystem().loginShellEnv() ?? ProcessInfo.processInfo.environment, overrides: [:]))
      let exec = FileManager.default.isExecutableFile
      var c = CloneProvisioner.Config(
        version: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String,
        destination: AutoSetup.cloneFolder(home: home), recordFile: AutoSetup.appFolder(home: home) + "/checkout",
        git: nil,
        pnpm: TalosAppLocator.findProgram("pnpm", searchPath: env["PATH"], home: home, isExecutable: exec), env: env)
      c.expectedCommit = Bundle.main.object(forInfoDictionaryKey: "TalosSourceCommit") as? String
      c.expectedSourceSHA256 = Bundle.main.object(forInfoDictionaryKey: "TalosSourceSHA256") as? String
      c.bun = TalosAppLocator.findProgram("bun", searchPath: env["PATH"], home: home, isExecutable: exec)
      c.claudeFound = {
        let ok = FileManager.default.isExecutableFile
        return TalosAppLocator.findProgram("claude", searchPath: env["PATH"], home: home, isExecutable: ok) != nil || ok(home + "/.local/bin/claude")
      }
      c.claudeInstaller = ClaudeInstaller(
        env: env, home: home, workDir: AutoSetup.appFolder(home: home), scriptPath: Bundle.main.path(forResource: "claude-install", ofType: "sh"))
      return c
    }
    /// Runs the provisioner (a test hands in one that answers without a network). `madeHere`: this run cloned or downloaded and verified
    /// the tree itself; false when it reused a folder that was already there.
    var runProvisioner: @Sendable (CloneProvisioner.Config, @Sendable (CloneProvisioner.Step, CloneProvisioner.State) -> Void)
      -> (result: CloneProvisioner.Result, madeHere: Bool) = { config, progress in
        CloneProvisioner(config).runReportingOrigin(progress: progress)
      }
    /// The Claude Code check for the agent this app will launch (`ClaudeUpgrader`), run before ANY use of a clone: a fresh fetch, the
    /// stamped clone and a recorded one alike. nil: not checked (a test that does not care).
    var makeUpgrader: (@Sendable () -> ClaudeUpgrader)? = nil
    let claudeLoads = ClaudeLoads()
    /// The app's own: the upgrader built from the supervisor's start environment and config, the bundled installer, the log.
    static func live(_ model: SupervisorController) -> Deps {
      var d = Deps()
      let sup = model.supervisor
      let home = NSHomeDirectory()
      let loads = d.claudeLoads
      d.makeUpgrader = {
        let ctx = sup.mainClaudeContext()
        let env = MacProxy.adding(to: ctx.env)
        let log: @Sendable (String) -> Void = { DesktopLog.setup($0) }
        var installer = ClaudeInstaller(
          env: env, home: home, workDir: AutoSetup.appFolder(home: home), scriptPath: Bundle.main.path(forResource: "claude-install", ofType: "sh"))
        installer.log = log
        installer.onLoad = { loads.tell($0) }
        return ClaudeUpgrader(
          env: env, claudePath: sup.currentConfig().claudePath, home: ctx.env["HOME"] ?? home, installer: installer,
          lockPath: AutoSetup.appFolder(home: home) + "/claude-update.lock", log: log)
      }
      // install.sh asks `command -v claude`: it must see the claude the agent will launch (nothing else about the PATH changes)
      let base = d.environment
      d.environment = {
        let e = base()
        let claude = MainClaude.find(
          claudePath: sup.currentConfig().claudePath, home: home, env: e, isExecutable: { FileManager.default.isExecutableFile(atPath: $0) })
        return ClaudeShim.apply(to: e, claude: claude, dir: AutoSetup.appFolder(home: home) + "/claude-shim")
      }
      return d
    }
    /// The owner's home: where the app's own folder and its own clone are.
    var home: String = NSHomeDirectory()
    /// The recorded clone the owner said yes to.
    var acceptance: any CloneAcceptance = KeychainCloneAcceptance()
    /// Folders a recorded clone may not be in. nil: `AgentFolderSetup.sessionFolders` (the Talos home, the agent folder, each
    /// thread's folder, the temp roots and the app's own support folder).
    var unsafeFolders: (@Sendable () -> [String])? = nil
    /// The environment the tools run in: the login shell's, as the checklist's other checks use. Blocks; called off the main thread.
    var environment: @Sendable () -> [String: String] = {
      // the app's own bun and tmux are on the PATH last; with no pnpm the installer uses bun (TALOS_JS_RUNTIME), and no git hook
      // installer runs (it would run git, which on a Mac without the developer tools opens Apple's install dialog)
      var e = BundledTools.jsRuntimeEnv(
        MacProxy.adding(
          to: LoginShellEnv.build(shellEnv: LiveSystem().loginShellEnv() ?? ProcessInfo.processInfo.environment, overrides: [:])))
      e["TALOS_NO_HOOKS"] = "1"
      if let p = BundledTools.appending(toPath: e["PATH"], dir: NSHomeDirectory() + "/.local/bin") { e["PATH"] = p }
      return e
    }
  }

  @Published private(set) var step: Step = .idle
  /// What the owner pressed when the Talos code had to be fetched first; Retry carries on with it.
  private var pending: CloneAction?
  private var autoTried = false
  private var leaveRecorded = false
  /// The folder box.
  @Published var path: String { didSet { if let d = shownDir, !isShown(d) { step = .idle } } }
  /// The folder a Connect or Replace card is about.
  private var shownDir: String? {
    switch step {
    case .confirmAdopt(let d, _, _), .confirmRepoint(let d, _): return d
    case .stopped(let f): return f.dir?.isEmpty == false ? f.dir : nil
    default: return nil
    }
  }
  /// Whether the folder box still names `dir`: the card never connects a folder other than the one the owner sees.
  private func isShown(_ dir: String) -> Bool {
    func real(_ p: String) -> String { PathUtil.canonical(PathUtil.expandTilde(p.trimmingCharacters(in: .whitespaces), home: NSHomeDirectory())) }
    return real(path) == real(dir)
  }
  /// Set by the last Create when the folder is fine but the installer left its "scheduler not added" marker: the plain words, once.
  /// The setup screens read it; the checklist's card carries it in its own note.
  private(set) var schedulerNote: String?
  /// Whether Claude is signed in, from the checklist's last check. false keeps the session from starting; nil does not.
  var signedIn: Bool?
  /// The new setup starts the agent itself once the owner reaches its end (sign-in and phone come first), so `finish` makes the folder
  /// and the setup file and starts nothing.
  var holdStart = false
  /// The agent that came back from a copy, while its setup runs.
  var restored: RestoredAgent?
  /// nil until the owner picks one: a flow with no picker (Advanced setup, the menu) writes no permission flag.
  var firstRunPermissionMode: PermissionMode?
  var busy: Bool {
    switch step {
    case .working, .provisioning: return true
    default: return false
    }
  }
  /// One fetch of the Talos code at a time, whoever asks (the automatic run, a button, a second press).
  private let fetch = SingleFlight<Provisioned?>()
  /// The Claude Code check of a clone that was already there: one at a time (`claudeReady`).
  private let claudeCheck = SingleFlight<String?>()
  /// What a provisioner run answered, and whether that run made the tree itself (`CloneProvisioner.runReportingOrigin`).
  struct Provisioned: Sendable { var result: CloneProvisioner.Result; var madeHere: Bool }
  private var fetchSteps = LinesBox()

  private let model: SupervisorController
  private let deps: Deps
  var claudeLoads: ClaudeLoads { deps.claudeLoads }

  init(model: SupervisorController, deps: Deps? = nil) {
    self.model = model
    self.deps = deps ?? Deps.live(model)
    path = model.supervisor.currentConfig().agentDir
  }

  // MARK: the three ways

  /// A new agent from this clone's install.sh. The installer refuses a folder that is not empty and not a Talos agent, and a
  /// synced folder; it warns about Desktop, Documents and Downloads. A Talos agent that is already there is not touched.
  func create() async {
    guard await ensureCheckout(then: .create) else { return }
    guard let (dir, repo) = target(for: .create) else { return }
    step = .working("Creating your agent in \(dir). This can take a few minutes.")
    schedulerNote = nil
    let env = deps.environment
    let home = deps.home
    let back = restored != nil
    // ONE installer run does everything, the scheduler included; the app never runs it a second time
    let result = await Task.detached {
      AgentFolderInstaller.create(
        repo: repo, dir: dir, env: env(), home: home, restored: back, mark: back ? nil : AutoSetup.appFolder(home: home) + "/setup-agent-folder",
        log: { DesktopLog.setup($0) })
    }.value
    switch result.outcome {
    case .done: finish(dir, repo: repo, schedulerLater: result.schedulerLater)
    case .failed, .needsConfirm, .needsUpdate, .wouldChange:
      let failure = result.failure ?? .needsChoice(log: "installer stopped")
      step = .stopped(await withPlan(failure, repo: repo))
    }
  }

  /// The Update card lists what the repair itself would do (`repair-agent-folder --json`, nothing written), not what the installer printed.
  private func withPlan(_ f: SetupFailure, repo: String) async -> SetupFailure {
    guard f.kind == .folderNeedsUpdate, let dir = f.update?.dir ?? f.dir, !dir.isEmpty else { return f }
    let env = deps.environment
    let home = NSHomeDirectory()
    let plan = await Task.detached { () -> FolderUpdate in
      let e = env()
      guard let bun = TalosAppLocator.findProgram("bun", searchPath: e["PATH"], home: home, isExecutable: FileManager.default.isExecutableFile)
      else { return FolderUpdate(dir: dir, unreadable: true) }
      return AgentFolderInstaller.updatePlan(bun: bun, repo: repo, dir: dir, env: e)
    }.value
    return .folderNeedsUpdate(plan, log: f.log)
  }

  /// "Update it": the installer's own `--apply --yes` (no terminal), then the repair's check that the agent's entry really launches.
  /// Only a verified run names the folder in `desktop.json`; a failure goes back to a categorised card. true: updated and set up.
  @discardableResult
  func updateFolder(dir given: String? = nil) async -> Bool {
    let dir: String
    if let given { dir = given } else if case .stopped(let f) = step, let d = f.update?.dir ?? f.dir, !d.isEmpty { dir = d } else { return false }
    guard let repo = cloneRoot(for: .create) else { return false }
    step = .working("Updating \(dir)\u{2026} This can take a minute.")
    let env = deps.environment
    let home = NSHomeDirectory()
    let check = deps.verifyRepair
    let run = await Task.detached { () -> AgentFolderInstaller.UpdateRun in
      let e = env()
      let bun = TalosAppLocator.findProgram("bun", searchPath: e["PATH"], home: home, isExecutable: FileManager.default.isExecutableFile)
      return AgentFolderInstaller.update(
        repo: repo, dir: dir, env: e, log: { DesktopLog.setup($0) },
        verify: { env in
          if let check { return check(repo, dir, env) }
          return bun.flatMap { AgentFolderInstaller.verifyWithCLI(bun: $0, repo: repo, dir: dir, env: env) }
        })
    }.value
    guard run.ok else {
      step = .stopped(run.failure ?? .updateFailed(dir: dir, why: nil, log: "no answer"))
      return false
    }
    finish(dir, repo: repo)
    return model.configured
  }

  /// Connect a Claude Code folder you already use: `talos-app adopt`, run through the pty human-only commands need. First the
  /// dry run, which becomes the card; the owner's yes runs it for real.
  func adopt() async {
    guard await ensureCheckout(then: .adopt) else { return }
    guard let (dir, repo) = target(mustExist: true, for: .adopt) else { return }
    step = .working("Reading \(dir)…")
    switch await runAdopt(repo: repo, dir: dir, mode: .dryRun) {
    case .done(let text), .wouldChange(let text): step = .confirmAdopt(dir: dir, plan: text, repoint: false)
    case .needsConfirm(let why): step = .confirmRepoint(dir: dir, why: await withPairingNote(why, repo: repo, dir: dir))
    case .failed(let why): step = .stopped(.needsChoice(log: why))
    }
  }

  /// The card that replaces another Talos's server in the folder says what that drops before the owner answers: the plain dry run stops
  /// at "another clone" without printing the plan, so the plan of the replacement is read (`--repoint --dry-run`, nothing written) for the
  /// sentence about the phone pairing. Nothing to say, or no answer: the card is as it was.
  private func withPairingNote(_ why: String, repo: String, dir: String) async -> String {
    var note: String?
    switch await runAdopt(repo: repo, dir: dir, mode: .dryRunRepoint) {
    case .done(let text), .wouldChange(let text): note = FolderUpdate.pairingSentence(in: text) == nil ? nil : FolderUpdate.pairingLine
    case .needsConfirm, .failed: note = nil
    }
    guard let note, !why.contains(note) else { return why }
    return why + "\n" + note
  }

  /// A Talos agent folder that is already set up. Nothing is written to it. A folder wired to another clone or another home is
  /// judged by the same dry run Adopt shows, and sent to Adopt, which asks before pointing it here.
  func choose() async {
    guard await ensureCheckout(then: .choose) else { return }
    guard let repo = cloneRoot(for: .choose) else { return }
    let cfg = model.supervisor.currentConfig()
    switch AgentFolderSetup.choose(path, home: NSHomeDirectory(), currentAgentDir: model.configured ? cfg.agentDir : nil) {
    case .refused(let why): step = .failed(why)
    case .ok(let dir):
      step = .working("Checking \(dir)…")
      switch await runAdopt(repo: repo, dir: dir, mode: .dryRun) {
      case .done: finish(dir, repo: repo)
      // a folder that adopting would change is never "fine": the same card Adopt shows, with the plan, asks first
      case .wouldChange(let text): step = .confirmAdopt(dir: dir, plan: text, repoint: false)
      case .needsConfirm(let why): step = .confirmRepoint(dir: dir, why: await withPairingNote(why, repo: repo, dir: dir))
      case .failed(let why): step = .stopped(.needsChoice(log: why))
      }
    }
  }

  // MARK: the cards

  /// Connect (Adopt's card) or Replace (the other-clone card).
  func confirm() async {
    let step0 = step
    let dir: String
    let repoint: Bool
    switch step {
    case .confirmAdopt(let d, _, let r): (dir, repoint) = (d, r)
    case .confirmRepoint(let d, _): (dir, repoint) = (d, true)
    default: return
    }
    guard isShown(dir) else { step = .idle; return }
    guard let repo = cloneRoot(for: .adopt) else { return }
    step = .working("Connecting \(dir)…")
    // `adopt --yes` never removes a stale hook, and one that cannot run keeps every tool call blocked: the repair removes the ones Talos wrote
    if case .confirmAdopt(_, let plan, _) = step0, AgentFolderSetup.connectNeedsRepair(plan: plan) {
      let env = deps.environment
      let home = NSHomeDirectory()
      let report = await Task.detached { () -> RepairReport? in
        let e = env()
        guard let bun = TalosAppLocator.findProgram("bun", searchPath: e["PATH"], home: home, isExecutable: FileManager.default.isExecutableFile)
        else { return nil }
        return AgentFolderInstaller.removeStaleHooks(bun: bun, repo: repo, dir: dir, env: e)
      }.value
      guard let report, report.ok else {
        step = .stopped(.updateFailed(dir: dir, why: report?.why, log: "repair-agent-folder before connect: \(report.map { "ok=\($0.ok) \($0.why)" } ?? "no answer")"))
        return
      }
    }
    switch await runAdopt(repo: repo, dir: dir, mode: repoint ? .repoint : .connect) {
    case .done: finish(dir, repo: repo, kitUpdate: true)
    case .needsConfirm(let why): step = .confirmRepoint(dir: dir, why: await withPairingNote(why, repo: repo, dir: dir))
    case .wouldChange: step = .stopped(.needsChoice(log: "adopt --yes answered with a plan (exit 10)"))
    case .failed(let why): step = .stopped(.needsChoice(log: why))
    }
  }

  func cancel() { step = .idle }

  // MARK: automatic setup (what the onboarding screen calls)

  /// Onboarding's one call: the Talos code, then the default agent folder, each only if it is not there. Tried once per window; a
  /// failure stays on the card with Retry (`retryProvision`).
  func autoSetup() async {
    guard !autoTried, !busy, !model.configured else { return }
    autoTried = true
    guard await ensureCheckout() else { return }
    _ = await ensureAgentFolder()
  }

  /// A clone to run scripts from: the one stamped in this app, the recorded one, or (a prebuilt app on a Mac with none) the public
  /// repository fetched at this app's tag into `AutoSetup.cloneFolder`, its dependencies checked, and recorded. `progress` is told
  /// each step as it happens (on the main thread); `step` carries the same for the built-in card. false: nothing usable yet, and
  /// `step` says why.
  @discardableResult
  func ensureCheckout(then action: CloneAction? = nil, progress: (@Sendable (CloneProvisioner.Step, CloneProvisioner.State) -> Void)? = nil)
    async -> Bool
  {
    pending = action
    // a clone that is already there (stamped in this app, or recorded) still gets the Claude Code check: install.sh would otherwise stop on
    // an old one with a fix meant for a terminal
    // ...but only a clone that is really usable: an old install's record that points at a moved, partial or older tree is ignored (and logged),
    // and a fresh copy is fetched
    if let s = usableStamped() { return await claudeReady(clone: s, progress: progress) }
    if let r = usableRecorded(), !startsOver(r) { return await claudeReady(clone: r, progress: progress) }
    setAsideOldRecord()
    var lines = CloneProvisioner.Step.allCases.map { ProvisionLine(step: $0, state: nil) }
    step = .provisioning(lines)
    if !fetch.isRunning { fetchSteps = LinesBox() }
    let box = fetchSteps
    let make = deps.provision
    let lists = SupervisorController.talosHome(cfg: model.supervisor.currentConfig(), env: model.launchEnv) + "/auto-update/code-files"
    let upgrader = deps.makeUpgrader
    let loads = deps.claudeLoads
    let run = deps.runProvisioner
    let unfinished = !model.configured
    let outcome = await fetch.run {
      await Task.detached { () -> Provisioned? in
        guard var config = make() else { return nil }
        config.claudeUpgrader = upgrader?()
        config.claudeFirst = { loads.waitForClaude() }
        config.fileLists = lists
        config.startOver = unfinished
        let report: @Sendable (CloneProvisioner.Step, CloneProvisioner.State) -> Void = { s, st in
          progress?(s, st)
          let snapshot = box.set(s, st)
          DispatchQueue.main.async { MainActor.assumeIsolated { self.showProvisioning(snapshot) } }
        }
        let r = run(config, report)
        return Provisioned(result: r.result, madeHere: r.madeHere)
      }.value
    }
    guard let result = outcome else {
      step = .failed("Talos has no way to download its code on this Mac. Use Choose… to point at a clone of the Talos repository.")
      return false
    }
    lines = box.lines
    switch result.result {
    case .ok(let clone):
      guard ownCloneAccepted(clone, madeHere: result.madeHere) else {
        CloneConfirmCenter.shared.request(clone)  // says nothing while setup runs: its page asks
        step = .confirmClone(clone: clone, then: pending ?? .acceptOnly)
        return false
      }
      guard deps.acceptance.accept(clone) else {
        step = .provisionFailed(lines, message: "Talos couldn't remember its new copy in the Keychain. Check that the login keychain is unlocked, then press Retry.")
        return false
      }
      step = .idle
      return true
    case .failed(_, let message):
      step = .provisionFailed(lines, message: message)
      return false
    }
  }

  /// A recorded copy nobody accepted, on a Mac whose setup is not finished. The app's own place: a setup that was cut short before its end
  /// left it, and it is fetched and checked again, never asked about and never used as it lies there. Any other place: only after the
  /// person asked for a fresh one (`leaveRecorded`). A build that can't check a download uses neither rule.
  private func startsOver(_ recorded: String) -> Bool {
    guard !model.configured, deps.expectedCommit()?.isEmpty == false, deps.acceptance.accepted() != recorded else { return false }
    return leaveRecorded || recorded == AutoSetup.cloneFolder(home: deps.home)
  }

  /// "Get a fresh one" on setup's page: the copy that was found is left as it is.
  func getFreshCopy() { leaveRecorded = true }

  /// Claude Code, when this Mac has none, while the Talos code is fetched. true: it was missing and is there now.
  func getClaude() async -> Bool {
    guard let make = deps.makeUpgrader else { return false }
    let loads = deps.claudeLoads
    loads.began()  // before anything else is asked for: the download of Talos's code looks at it
    return await Task.detached {
      defer { loads.over() }
      return make().installMissing()
    }.value
  }

  /// The clone this app was built from, when it is there and whole; else nil (and the reason in the setup log).
  private func usableStamped() -> String? {
    guard let s = deps.repoRoot(), !s.isEmpty else { return nil }
    if let why = AgentFolderSetup.cloneProblem(s) {
      DesktopLog.setup("ignoring the clone this Talos was built from (\(s)): \(why)")
      return nil
    }
    return s
  }

  /// The recorded clone, when it is checked and usable (`AgentFolderSetup.recordedCloneStale`); else nil, with the reason in the setup log.
  private func usableRecorded() -> String? {
    guard let r = deps.recordedRoot(), !r.isEmpty else { return nil }
    if let why = AgentFolderSetup.recordedCloneStale(r, expectedCommit: deps.expectedCommit()) {
      DesktopLog.setup("ignoring the recorded clone (\(r)): \(why)")
      return nil
    }
    return r
  }

  /// A stale copy at the app's own fixed place (whatever the record names) would make the fresh download refuse ("already exists"): that
  /// copy is moved aside, never deleted.
  private func setAsideOldRecord() {
    guard let stale = AgentFolderSetup.staleFixedCopy(home: deps.home, expectedCommit: deps.expectedCommit()),
      let to = AgentFolderSetup.moveAsideTarget(clone: stale, home: deps.home)
    else { return }
    if let moved = deps.moveAside(stale, to) {
      DesktopLog.setup("moved the old copy of Talos at \(stale) to \(moved)")
    } else {
      DesktopLog.setup("could not move the old copy of Talos at \(stale) aside")
    }
  }

  /// The Claude Code check before a clone that was already there is used. It says what it is doing on the card and in `progress`; a
  /// failure stays on the card with Retry (`retryProvision`), which runs it again.
  private func claudeReady(clone: String, progress: (@Sendable (CloneProvisioner.Step, CloneProvisioner.State) -> Void)?) async -> Bool {
    guard let make = deps.makeUpgrader else { return true }
    var shown = false
    let say: @Sendable (String) -> Void = { text in
      progress?(.claude, .waiting(text))
      DispatchQueue.main.async {
        MainActor.assumeIsolated {
          self.step = .provisioning([ProvisionLine(step: .claude, state: .waiting(text))])
        }
      }
    }
    // one check at a time in this window: a second Create, Adopt or Choose waits for this one and gets its answer (another window or
    // app waits on the upgrader's file lock)
    let why = await claudeCheck.run {
      await Task.detached { () -> String? in
        make().ensure(minimum: ClaudeCodeUpgrade.minimum(cloneRoot: clone), say: say)
      }.value
    }
    if case .provisioning = step { shown = true }
    if let why {
      progress?(.claude, .failed(why))
      step = .provisionFailed([ProvisionLine(step: .claude, state: .failed(why))], message: why)
      return false
    }
    progress?(.claude, .done)
    if shown { step = .idle }
    return true
  }

  /// The clone this app just made counts as accepted (no click) only when THIS run cloned or downloaded and verified the tree
  /// (`madeHere`: never a folder that was already there, whatever its marker says, since anything able to write the owner's files
  /// can plant one), it is provably the app's own fixed-place clone, named by the app's own record, and it passes every check a
  /// recorded clone passes (`AgentFolderSetup.ownCloneMayBeAccepted`). Anything else is asked about. This only decides;
  /// `ensureCheckout` writes the acceptance.
  func ownCloneAccepted(_ clone: String, madeHere: Bool) -> Bool {
    madeHere
      && AgentFolderSetup.ownCloneMayBeAccepted(
        clone: clone, record: AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: deps.home)), home: deps.home,
        unsafe: unsafeFolders())
  }

  private func showProvisioning(_ lines: [ProvisionLine]) {
    if case .provisioning = step { step = .provisioning(lines) }
  }

  /// Retry on the fetch card: run it again (a clone already made is reused), then whatever the owner had pressed.
  func retryProvision() async {
    guard case .provisionFailed = step else { return }
    let action = pending
    guard await ensureCheckout(then: action) else { return }
    pending = nil
    switch action {
    case .create: await create()
    case .adopt: await adopt()
    case .choose: await choose()
    case .acceptOnly: break
    case nil: _ = await ensureAgentFolder()
    }
  }

  /// The default agent folder, made with no question: Create on `AutoSetup.defaultAgentDir` unless an agent is already set up. An
  /// installer refusal (a folder that is not empty and not a Talos agent) stays on the card; nothing is deleted. true: set up.
  @discardableResult
  func ensureAgentFolder() async -> Bool {
    schedulerNote = nil
    if model.configured { return true }
    if path.trimmingCharacters(in: .whitespaces).isEmpty { path = AutoSetup.defaultAgentDir }
    await create()
    return model.configured
  }

  func declineUpgrade() {
    if case .offerUpgrade(_, _, _, let note) = step { step = .done(note) }
  }

  // MARK: shared

  /// The clone Talos runs scripts from, once it is whole. Create, Adopt and Choose all ask here; a partial one is said plainly. The
  /// stamped clone is part of the signed app. A recorded one must pass the session-folder and ownership rules, and must be the one
  /// the owner said yes to; another puts the clone card up instead (and `useClone` runs `action` after the yes).
  private func cloneRoot(for action: CloneAction) -> String? {
    if let stamped = usableStamped() { return stamped }
    let recorded = deps.recordedRoot() ?? ""
    if let why = recordedProblem(recorded) {
      step = .stopped(.needsChoice(log: why))
      return nil
    }
    if deps.acceptance.accepted() != recorded {
      step = .confirmClone(clone: recorded, then: action)
      return nil
    }
    return recorded
  }

  private func unsafeFolders() -> [String] {
    deps.unsafeFolders?()
      ?? AgentFolderSetup.sessionFolders(
        talosHome: model.workersHome, agentDir: model.supervisor.currentConfig().expandedAgentDir(home: NSHomeDirectory()),
        configJSON: FileManager.default.contents(atPath: model.workersHome + "/config.json"), supportDir: SupervisorController.supportDir)
  }

  private func recordedProblem(_ recorded: String) -> String? {
    if recorded.isEmpty { return AgentFolderSetup.cloneProblem("") }
    let avoid = unsafeFolders()
    let file = deps.recordFile
      ?? AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: NSHomeDirectory()))?.file
      ?? AutoSetup.appFolder(home: NSHomeDirectory()) + "/checkout"
    return AgentFolderSetup.recordedCloneProblem(recorded, recordFile: file, unsafe: avoid)
      ?? AgentFolderSetup.cloneProblem(recorded)
  }

  /// Use this clone, on the clone card: remembered as `acceptShown` says, then what the owner pressed runs.
  func useClone() async {
    guard case .confirmClone(let shown, let action) = step, acceptShown() else { return }
    switch action {
    case .create: await create()
    case .adopt: await adopt()
    case .choose: await choose()
    case .acceptOnly: step = .done("Talos will use \(shown) and can keep itself up to date.")
    }
    CloneConfirmCenter.shared.clear()
  }

  /// The yes to the clone that is asked about: remembered only if the record still names the one that was shown and it still passes. Runs nothing.
  func acceptShown() -> Bool {
    guard case .confirmClone(let shown, _) = step else { return false }
    let now = deps.recordedRoot() ?? ""
    guard now == shown else {
      step = .failed("The recorded clone changed while this card was open (it now says \(now.isEmpty ? "nothing" : now)). Nothing ran.")
      return false
    }
    if let why = recordedProblem(shown) {
      step = .stopped(.needsChoice(log: why))
      return false
    }
    guard deps.acceptance.accept(shown) else {
      step = .failed("Talos couldn't remember this clone in the Keychain, so nothing ran. Try again; if it keeps failing, check that the login keychain is unlocked.")
      return false
    }
    return true
  }

  /// The folder box as an absolute path, and the clone. A failure is already on the card.
  private func target(mustExist: Bool = false, for action: CloneAction) -> (dir: String, repo: String)? {
    let home = NSHomeDirectory()
    let dir = PathUtil.expandTilde(path.trimmingCharacters(in: .whitespaces), home: home)
    if dir.isEmpty || !dir.hasPrefix("/") {
      step = .failed("Type the folder as a full path starting with / or ~.")
      return nil
    }
    if mustExist {
      let c = AgentFolderCheck.check(dir, home: home)
      if c.isProblem {
        step = .failed(c.text)
        return nil
      }
    }
    guard let repo = cloneRoot(for: action) else { return nil }
    return (dir, repo)
  }

  /// The folder is ready: name it in `desktop.json`, start the session if Claude is signed in, and say what happened. A kit 1.x
  /// folder that was adopted (`kitUpdate`) also gets the update card; one Create just installed is current.
  private func finish(_ dir: String, repo: String, kitUpdate: Bool = false, schedulerLater: Bool = false) {
    let wasConfigured = model.configured
    if let why = model.useAgentFolder(dir, launchArgs: AgentFolderSetup.launchArgs(repo: repo, permissionMode: firstRunPermissionMode), restored: restored) {
      step = .failed(why)
      return
    }
    var note: String
    if wasConfigured {
      note = "\(dir) is now the agent folder. It applies the next time the agent starts (\(MacWords.restartMyAgent) in the menu bar item)."
    } else if holdStart {
      note = "Set up."
    } else if signedIn == false {
      note =
        "Set up. Claude isn't signed in, so nothing has started: press Switch account\u{2026} in \(MacSettingsText.accountsPath) to sign in, then choose \(MacWords.startMyAgent) in the menu bar item."
    } else {
      note =
        model.beginSession(model)
        ? "Set up, and the session is starting. The first time, Claude asks you to confirm a few things: connector and permission questions come as a Talos popup with buttons; for the folder question, open \(MacWords.agentScreenPath)."
        : "Set up, but the session did not start (\(MacSettingsText.agentPath) says why). Choose \(MacAgentNowText.start) there when you are ready."
    }
    if let f = FirstRun.protectedFolder(dir, home: NSHomeDirectory()) {
      note += " The folder is inside \(f), which macOS protects, so macOS asks Talos once."
    }
    if schedulerLater {
      schedulerNote = AgentFolderSetup.chronosLater
      if !holdStart { note += " " + AgentFolderSetup.chronosLater }
    }
    if kitUpdate, let v = AgentFolderSetup.kit1Version(in: dir) {
      let command = (["bash"] + AgentFolderSetup.upgradeArguments(repo: repo, dir: dir)).map(LaunchSpec.shellQuote).joined(separator: " ")
      step = .offerUpgrade(dir: dir, version: v, command: command, note: note)
    } else {
      step = .done(note)
    }
  }

  // MARK: running things (off the main thread)

  enum AdoptMode { case dryRun, dryRunRepoint, connect, repoint }
  enum AdoptResult { case done(String), needsConfirm(String), wouldChange(String), failed(String) }

  /// `talos-app adopt` through the pty (`TalosAppCLI.run`): it refuses without a terminal, and this is how the checklist gives
  /// it one. The clone's own bridge runs, the one that Create and `install.sh` register.
  private func runAdopt(repo: String, dir: String, mode: AdoptMode) async -> AdoptResult {
    let env = deps.environment
    let args = AgentFolderSetup.adoptArguments(dir: dir, dryRun: mode == .dryRun || mode == .dryRunRepoint, repoint: mode == .repoint || mode == .dryRunRepoint)
    let out = await Task.detached { () -> TalosAppCLI.Output? in
      let e = env()
      let home = NSHomeDirectory()
      guard let bun = TalosAppLocator.findProgram("bun", searchPath: e["PATH"], home: home, isExecutable: FileManager.default.isExecutableFile)
      else { return nil }
      return TalosAppCLI.run(
        .init(command: [bun, "--no-env-file", "run", repo + "/apps/bridge/src/cli.ts"], env: e), args, timeout: 120)
    }.value
    let text = out?.text ?? ""
    switch AgentFolderSetup.adoptOutcome(status: out?.status, output: text, dir: dir) {
    case .done: return .done(text.trimmingCharacters(in: .whitespacesAndNewlines))
    case .needsConfirm(let why): return .needsConfirm(why)
    case .wouldChange(let plan): return .wouldChange(plan)
    case .needsUpdate: return .failed("talos-app adopt answered like the installer (exit 10 with an update)")
    case .failed(let why):
      return .failed(out == nil ? "talos-app could not run (bun was not found, or it did not start)" : why)
    }
  }
}

/// The fetch's steps as they stand, written from the background thread and read on the main one.
private final class LinesBox: @unchecked Sendable {
  private let lock = NSLock()
  private var v = CloneProvisioner.Step.allCases.map { AgentFolderFlow.ProvisionLine(step: $0, state: nil) }
  var lines: [AgentFolderFlow.ProvisionLine] { lock.withLock { v } }
  func set(_ s: CloneProvisioner.Step, _ st: CloneProvisioner.State) -> [AgentFolderFlow.ProvisionLine] {
    lock.withLock {
      if let i = v.firstIndex(where: { $0.step == s }) { v[i].state = st }
      return v
    }
  }
}
