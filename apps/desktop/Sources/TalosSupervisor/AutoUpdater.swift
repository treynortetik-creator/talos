import CryptoKit
import Darwin
import Foundation
import TalosDesktopCore

/// The Mac app's own updater (the decisions are `AutoUpdate` and `ReleaseManifest` in the core). A look every `quietPoll` seconds on
/// its own queue:
///   1. A pending update from before (`pending.json`) is settled first: the running version says whether it took; the line is posted.
///   2. With `desktop.json` `auto_update` off nothing is fetched, and a release waiting for its moment is dropped.
///   3. On launch (after `firstCheckAfter`) and every `checkEvery`, unless this app runs from a translocated copy (then one line, once,
///      says to move it to Applications and reopen it, and nothing is fetched): latest.json and its signature from the feed (size caps, timeouts),
///      checked against the key pinned in this build; a newer release's zip downloaded and checked (its size and sha256 here, then
///      install.sh --check-only: codesign, Gatekeeper, the Developer ID team), the bridge checkout checked clean and the release's
///      public commit fetched into it (nothing moves yet). All the slow work happens here, while the sessions may be busy. A refusal
///      is said once per version and reason, and a failed release is not tried again for a day; a fetch that fails is only logged.
///   4. It waits for quiet (`look`: every session quiet, no background work), `quietLooks` looks in a row; an agent still mid-turn gets
///      `AutoUpdate.graceWindow` (AutoUpdaterGrace.swift), then the update goes anyway: it never gives up and waits again (#1827).
///   5. The 2-minute notice in the default thread. A message from the owner in it (`ownerActivity` changes) or a look that is not
///      quiet postpones the update by `postponeFor`; then it waits for quiet again.
///   6. `auto-update-apply.sh --prepare` (a copy) moves the checkout to the release's commit and installs its packages; the app waits.
///   7. Quiet again, `quietLooks` looks in a row, and no owner message. Anything else puts the checkout back (`--restore`) and
///      postpones. Then `--swap` runs in a session of its own: install.sh --from-release quits this app, swaps it and opens the new
///      one; the swap writes its result before Talos opens again.
/// Every step's outcome is one audit row (`auto_update <event> ...`). Nothing before the swap changes the app; nothing before step 6
/// changes the checkout, and any way out of steps 6 and 7 but the swap puts it back.
public final class AutoUpdater: @unchecked Sendable {
  public struct Options: Sendable {
    public var talosHome: String
    /// The running bundle; the swap installs into its folder.
    public var appPath: String
    /// The running version (`CFBundleShortVersionString`); nil installs nothing.
    public var appVersion: String?
    /// The release keys pinned in this build (`ReleaseTrust.keys`); empty installs nothing.
    public var keys: [ReleaseKey]
    /// Tests only: a file:// or loopback http feed.
    public var allowLocalFeed = false
    public var firstCheckAfter: Double = 60
    public var checkEvery: Double = AutoUpdate.checkEvery
    /// The next look is `checkEvery` plus or minus up to this (random per check); tests set 0.
    public var checkJitter: Double = AutoUpdate.checkJitter
    public var quietPoll: Double = AutoUpdate.quietPoll
    public var quietCap: Double = AutoUpdate.quietCap
    /// The automatic path stops waiting on Main's unsent text once it has been unchanged this long.
    public var draftStaleAfter: Double = AutoUpdate.draftStaleAfter
    public var noticeFor: Double = AutoUpdate.noticeFor
    public var postponeFor: Double = AutoUpdate.postponeFor
    public var fetchTimeout: Double = 30
    public var downloadTimeout: Double = 900
    /// install.sh --check-only (Gatekeeper may ask Apple online).
    public var checkTimeout: Double = 300
    public var gitTimeout: Double = 120
    /// The public repository the release's commit is fetched from, by this address and never by the checkout's own `origin`. https
    /// only; a local path or file:// address is used only with `allowLocalFeed` (tests).
    public var repoURL: String = CloneProvisioner.publicRepo
    /// git by full path; nil: looked for (`HardenedGit.resolve`). A test names one.
    public var gitPath: String?
    /// The prepare step: the checkout move and `pnpm install`.
    public var prepareTimeout: Double = 1200
    /// The health gate: how long the swap waits for the new app's own healthy report before it puts the previous app back.
    public var healthWait: Double = 300
    /// #1872: seconds between the launch look's re-looks (AutoUpdaterSetup.swift); the others: the quick looks (AutoUpdaterLooks.swift).
    public var launchLookEvery: Double = 5, finalLookEvery: Double = 2, settleLookEvery: Double = 2, healthySteadyFor: Double = 20
    /// The apply script to copy and run; nil: the checkout's own.
    public var applyScript: String?
    /// The public commit this app was built from (`TalosSourceCommit`); nil (a dev build) never catches the checkout up (`AutoUpdaterCatchup.swift`).
    public var bundledCommit: String?
    public var auditLogPath: String?
    public init(talosHome: String, appPath: String, appVersion: String?, keys: [ReleaseKey]) {
      self.talosHome = talosHome
      self.appPath = appPath
      self.appVersion = appVersion
      self.keys = keys
    }
  }

  public struct Hooks: Sendable {
    /// `auto_update` and `update_feed_url` as desktop.json says now (off whenever it cannot be read).
    public var settings: @Sendable () -> (on: Bool, feed: String?)
    /// The bridge checkout (the owner's clone of the public repo); nil when none can be used.
    public var checkout: @Sendable () -> String?
    /// A recorded clone that is sound but whose path the owner (or this app) never accepted: the update cannot use it until they do.
    public var unacceptedClone: @Sendable () -> String? = { nil }
    /// Plain words when the Keychain could not be read for a recorded clone (so nobody can say whether it was accepted); nil otherwise.
    public var keychainProblem: @Sendable () -> String? = { nil }
    /// Asks the owner to accept such a clone (the app's "Allow Talos to update itself?" prompt), naming the release that waits. Called at
    /// every check that meets one; the app decides how often to show it. Never accepts by itself.
    public var offerClone: @Sendable (_ clone: String, _ version: String) -> Void = { _, _ in }
    /// Why the Mac is not quiet now (empty: quiet): sessions and background work.
    public var look: @Sendable () -> [String]
    /// #1827: one line into one thread (`talos-app post` to that thread). The updater tells each thread it restarted, once, after the update.
    public var postToThread: @Sendable (_ thread: String, _ text: String) -> Bool = { _, _ in true }
    /// The launch catch-up's own look (#1484): `look`, except that a thread session's stale hold falls through. nil: `look`.
    public var catchupLook: (@Sendable () -> [String])?
    /// A fingerprint of the unsent text in Main's box as it reads now (never the text); nil when unreadable. Same fingerprint, same text.
    public var draftFingerprint: @Sendable () -> String? = { nil }
    /// The text in Main's box may be only part of the draft (scrolled out of sight), so a copy would not be whole.
    public var draftPartial: @Sendable () -> Bool = { false }
    /// A thread's display name for the update window (its id when it has none).
    public var threadName: @Sendable (_ id: String) -> String = { $0 }
    /// One line into the default thread.
    public var post: @Sendable (String) -> Void
    /// The same for a line about how an update ended, sent again until it is out. nil: `post`.
    public var postKept: (@Sendable (String) -> Void)?
    /// The environment the scripts run with (the login shell's PATH).
    public var env: @Sendable () -> [String: String]
    /// Changes whenever the owner sends a message (the bridge's status.json `last_owner_at`); nil when it cannot be read.
    public var ownerActivity: @Sendable () -> String? = { nil }
    /// This app is healthy now (`AutoUpdate.healthy`: Main running, the bridge live on the relay). Only the version a pending update
    /// is for ever reports it.
    public var healthy: @Sendable () -> Bool = { false }
    /// Main runs on the SDK under the helper and is up: this app has no Main of its own, so an Update now goes on without `healthy` (the pane health
    /// is never true there). An automatic update needs `healthy` (wired to the helper's Main being up, and the bridge live), `mainCanRestart`,
    /// and the proof after the swap.
    public var sdkMainUp: @Sendable () -> Bool = { false }
    /// This app is healthy after an update to `commit` that began at `since` (wall seconds): `AutoUpdate.healthyAfterUpdate`, the
    /// bridge running the release's code, started after the swap, under this app's Main.
    public var healthyAfterUpdate: @Sendable (_ commit: String, _ since: Double) -> Bool = { _, _ in false }
    /// Main still runs older bridge code than `commit`: restart it onto the release (the supervisor's own restart, once per commit,
    /// when nobody is typing and the restart check says it comes back).
    public var restartMainForUpdate: @Sendable (_ commit: String) -> Void = { _ in }
    public var mainOnSdk: @Sendable () -> Bool = { false }
    /// After a rollback: whether the live bridge still runs other code than `commit` (the checkout's HEAD now).
    public var bridgeNotOn: @Sendable (_ commit: String) -> Bool = { _ in false }
    /// Main cold-restarted onto the checkout's `commit` (`Supervisor.restartMain(onto:)`).
    public var restartMainOnto: @Sendable (_ commit: String) -> AutoUpdate.MainRestart = { _ in .notNeeded }
    /// The launchd helper that runs the thread sessions, kickstarted onto `commit` (CLI mode; on the SDK `restartMainOnto` is that kickstart), and
    /// whether it (re)started after `since` (wall seconds). Only the launch catch-up asks (#1458).
    public var restartHelperOnto: @Sendable (_ commit: String) -> AutoUpdate.MainRestart = { _ in .notNeeded }
    public var helperStartedAfter: @Sendable (_ since: Double) -> Bool = { _ in true }
    /// #1806: restarts the launchd helper if it runs other code than `head` (nil: nothing done); `helperBusy`: an SDK turn is running.
    public var restartStaleHelper: @Sendable (_ head: String) -> (from: String, answer: AutoUpdate.MainRestart)? = { _ in nil }
    /// #1806: the switch's own restart of a stale helper: fresh, and never while `helperBusy` (`SdkHelperRestarter.restartForSwitch`).
    public var kickHelperForSwitch: @Sendable (_ head: String) -> SdkHelperRestarter.SwitchKick = { _ in .current }
    public var helperBusy: @Sendable () -> Bool = { false }
    /// #1871: the background helper already runs `commit` (its own record names it, and its process): recorded before the swap.
    public var helperRunsCommit: @Sendable (_ commit: String) -> Bool = { _ in false }
    /// Before a swap: Main can be restarted onto the release afterwards (`Supervisor.mainCanRestartForUpdate`).
    public var mainCanRestart: @Sendable () -> Bool = { true }
    /// #1872: setup has finished on this Mac now (`FirstStartCheck` is done, or Main's bridge has run here); the updater records it once, for good.
    public var setupDone: @Sendable () -> Bool = { true }
    /// #1872: Main is running now (the pane, or the SDK host's Main), whatever its bridge says.
    public var mainIsUp: @Sendable () -> Bool = { false }
    /// What an Update now would do with the unsent text in Main's box, asked while it waits (nothing is saved).
    public var draftPlan: @Sendable () -> UpdateStatus.DraftPlan = { .none }
    /// Saves the unsent text in Main's box for the update, right before the swap; the app puts it back after the restart. `.keep`
    /// when saved, `.cannotKeep` when it could not be, `.none` when there was nothing.
    public var keepDraft: @Sendable (_ version: String) -> UpdateStatus.DraftPlan = { _ in .none }
    /// An update this app recorded has ended: the saved copy of the draft is shown to the owner (it happened, or it started and failed:
    /// Main may have been restarted), or deleted (the swap never started).
    public var draftSettled: @Sendable (_ version: String, _ outcome: DraftOutcome) -> Void = { _, _ in }
    /// Every step the update window shows (`UpdateStatus`), on the updater's queue (a download's progress on the network's): the receiver hops to its own thread.
    public var onStatus: @Sendable (UpdateStatus) -> Void = { _ in }
    /// A newer release whose signature passed: where its notes are, for the update window. Called before the status that names it.
    public var onRelease: @Sendable (ReleaseNotes) -> Void = { _ in }
    /// The build the relay reports on its /healthz now (nil: no relay set, or it did not answer).
    public var relayBuild: @Sendable () -> String? = { nil }
    /// Tests only: what the stand-ins for open, osascript and install.sh need in the fixed environment (the app adds nothing).
    public var testScriptEnv: @Sendable () -> [String: String] = { [:] }
    public var run: @Sendable (_ argv: [String], _ env: [String: String], _ timeout: Double) -> RunResult = { a, e, t in
      ProcessRunner.run(a, env: e, timeout: t)
    }
    /// Starts the swap in a session of its own (it outlives this app); its pid, or nil.
    public var spawn: @Sendable (_ argv: [String], _ env: [String: String], _ log: String) -> Int32? = AutoUpdater.spawnDetached
    /// The body of `url` if it is at most `max` bytes; nil on any failure.
    public var fetch: @Sendable (_ url: URL, _ max: Int, _ timeout: Double) -> Data? = CappedFetch.data
    /// `url` saved to `path`, at most `max` bytes; false on any failure. `progress`: the bytes received so far, from any thread.
    public var download:
      @Sendable (_ url: URL, _ path: String, _ max: Int, _ timeout: Double, _ progress: @escaping @Sendable (Int) -> Void) -> Bool = CappedFetch.file
    /// Asked only after a fetch failed: the Mac has no internet connection at all (so the answer is "offline", not "the server").
    public var offline: @Sendable () -> Bool = { false }
    /// 0 up to 1, for the check's jitter.
    public var random: @Sendable () -> Double = { Double.random(in: 0..<1) }
    public var awake: @Sendable () -> Double = { AutoUpdater.awakeSeconds() }  // not counting sleep (AutoUpdaterClock.swift)
    public var wall: @Sendable () -> Double = { Date().timeIntervalSince1970 }
    /// The kernel's start time of a process (nil: gone): the swap is known by its pid AND this.
    public var processStart: @Sendable (Int32) -> Double? = { ProcessInspect.basic($0)?.startTime }
    public var processAwakeStart: @Sendable (Int32) -> Double? = { AutoUpdater.awakeStart($0) }  // on `awake`'s clock
    /// Stops the swap's process group (its own session) once it is over its time.
    public var stopGroup: @Sendable (Int32) -> Void = { _ = killpg($0, SIGTERM) }
    public init(
      settings: @escaping @Sendable () -> (on: Bool, feed: String?), checkout: @escaping @Sendable () -> String?,
      look: @escaping @Sendable () -> [String], post: @escaping @Sendable (String) -> Void,
      env: @escaping @Sendable () -> [String: String]
    ) {
      self.settings = settings
      self.checkout = checkout
      self.look = look
      self.post = post
      self.env = env
    }
  }

  struct Ready: Equatable {
    var manifest: ReleaseManifest
    var zip: String
    var checkout: String
    var dest: String
    var checkedAt: Double
    /// When it became ready: the 2-hour cap counts from here, postponements included.
    var readyAt: Double
  }

  enum Phase: Equatable {
    case idle(next: Double)
    /// Waiting for quiet; nothing is tried before `notBefore` (after a postponement).
    case waiting(Ready, QuietWait, notBefore: Double)
    /// The 2-minute notice is out; `owner` is the owner's activity when it went out.
    case notice(Ready, until: Double, owner: String?)
    /// The checkout is on the release's commit; quiet once more, then the swap. `ref`: where the checkout was.
    case final(Ready, QuietWait, owner: String?, ref: String)
    case applying(pid: Int32)
  }

  public let options: Options
  let hooks: Hooks
  let queue = DispatchQueue(label: "talos.auto-update")
  var phase: Phase
  private var timer: DispatchSourceTimer?
  private var saidOff = false
  /// Install this update with the setting off (#1323, `installOnce`): this release only; it ends when the updater is idle again.
  var once = false; var dirtyDetail: String?  // dirtyDetail: the first files the last --preflight named on a .dirty refusal
  private var saidNoKey = false
  /// When the swap of this process's own pending update was asked to stop (over `applyCap`).
  var stopAskedAt: Double?
  let repairLock = NSLock()
  var heldForRepair: AutoUpdate.Pending?  // behind `repairLock`; see `repairHold` (AutoUpdaterRepair.swift)
  /// Since when (awake) a rollback has waited for Main to be restartable onto the previous code.
  private var goingBackSince: Double?
  private let statusLock = NSLock()
  private var _status = UpdateStatus.idle
  /// What the update window shows now.
  public var status: UpdateStatus { statusLock.withLock { _status } }
  /// The owner pressed Update now: the quiet rule and the 2-minute notice are skipped for this update, the health gate is not.
  var forced = false { didSet { if !forced { graceOver = false; graceStart = nil; forcedBounced = false } } }
  /// #1827 (AutoUpdaterGrace.swift): since when (awake) an update has waited out its grace window, and whether the window is over (forced through).
  var graceStart: Double?
  var graceOver = false
  var gateFails = 0  // pre-swap gate failures in a row (AutoUpdaterGrace.swift): the wait doubles; gateTold: the owner was told once
  var gateTold = false
  var gateWhy: String?  // the plain reason the gate postponed the update, until its backoff ends: a look must not say "ready" meanwhile (#1872)
  var restartedRetried = false
  var forcedBounced = false  // the prepare was put back once: the quiet looks count again, so the 2-hour end of an Update now still comes
  /// The launch catch-up (AutoUpdaterCatchup.swift): looked at once per process, and the run in flight.
  var catchupTried = false
  var staleHelper: QuietWait? = QuietWait()  // #1806: the launch's one helper check; nil once done
  var catchup: CatchupRun?
  var catchupOffer: CatchupRun?  // automatic updates are off: the run waits for the owner's Finish update
  /// Updates on, the catch-up's waits never ended three times: quiet retries go on (`catchupRetryDue`), Finish update is a shortcut.
  var catchupBackoff: CatchupRun?
  var catchupRetryAt = 0.0
  let phone = PhoneUpdateBox(), settleNap = ProcessActivityNapGuard(reason: "Talos finishes its update")  // AutoUpdaterPhone.swift, AutoUpdaterLooks.swift
  let checkLock = NSLock()
  var checkState = CheckState.free, ownerAsks = 0  // behind `checkLock` (AutoUpdaterChecking.swift)
  var forcedWait = QuietWait()
  var forcedOwner: String?
  var forcedThreads = ForcedThreads()
  var draftWatch = DraftWatch()
  /// The reasons last logged while an Update now waits: logged again only when they change.
  var forcedWhySaid: String?
  /// Looks for an Update now when the updater's own timer is not running (Talos not set up, or its timer never started): without it the
  /// press would wait for a look nobody makes.
  var forcedTimer: DispatchSourceTimer?
  var launchLookTimer: DispatchSourceTimer?, finalTimer: DispatchSourceTimer?, settleTimer: DispatchSourceTimer?, healthyRun: (since: Double, last: Double)?  // AutoUpdaterSetup.swift, AutoUpdaterLooks.swift
  var retryAt: Double?  // when (awake) the one quiet retry of a failed automatic check is due (AutoUpdaterRetry.swift)
  /// A check the owner asked for is queued or running: another ask while it runs is the same ask.
  private let manualBusy = NSLock()
  private var manualPending = false
  /// When (awake) the relay's build was last looked at, and what it said.
  private var lastRelayLook = -Double.infinity
  private var relayBehindNow: String?

  public init(options: Options, hooks: Hooks) {
    self.options = options
    self.hooks = hooks
    self.phase = .idle(next: hooks.awake() + options.firstCheckAfter)
  }

  var dir: String { options.talosHome + "/" + AutoUpdate.folder }
  var pendingPath: String { dir + "/pending.json" }
  var resultPath: String { dir + "/result.json" }
  var preparePath: String { dir + "/prepare.json" }
  var saidPath: String { dir + "/said.json" }
  var failedPath: String { dir + "/failed.json" }
  var scriptPath: String { dir + "/auto-update-apply.sh" }
  var skippedPath: String { dir + "/skipped.json" }
  func healthPath(_ version: String) -> String { dir + "/" + AutoUpdate.healthFileName(version) }

  public func start() {
    queue.async { self.cancelLaunchLook(); self.startSettleLooks() }  // setup finished in this run: the timer takes over from the launch look
    let t = DispatchSource.makeTimerSource(queue: queue)
    t.schedule(deadline: .now() + Self.firstLookAfter, repeating: options.quietPoll)
    t.setEventHandler { [weak self] in self?.tickLocked() }
    timer = t
    t.resume()
    startPhoneLooks()
  }

  public func stop() {
    queue.sync {
      cancelLaunchLook(); cancelFinalLooks(); cancelSettleLooks()
      stopPhoneLooks()
      forcedTimer?.cancel()
      forcedTimer = nil
      timer?.cancel()
      timer = nil
    }
  }

  /// One look, now (tests, and the timer).
  public func tick() { queue.sync { tickLocked() } }

  func audit(_ event: String, _ fields: [String: String] = [:]) {
    guard let path = options.auditLogPath else { return }
    let kv = fields.keys.sorted().map { "\($0)=\(WorkerNotice.logValue(fields[$0] ?? ""))" }.joined(separator: " ")
    let line = "\(ISO8601DateFormatter().string(from: Date())) auto_update \(event)\(kv.isEmpty ? "" : " " + kv)\n"
    AuditLog.append(line, to: path)
  }

  /// This process moved the checkout (or is about to) and has not handed it to the swap yet: its pending record is its own.
  var ownsPending: Bool {
    switch phase {
    case .final: return true
    default: return false
    }
  }

  /// When the next look is due: `checkEvery` after `base`, moved by up to `checkJitter` either way. The wait for a release that failed
  /// (a day) is a separate rule (`AutoUpdate.recentlyFailed`) and is not shortened by this.
  func nextCheck(_ base: Double) -> Double {
    base + options.checkEvery + (hooks.random() * 2 - 1) * options.checkJitter
  }

  func setStatus(_ s: UpdateStatus) {
    if feedKeepsOffer(s) { return }
    let changed = statusLock.withLock { () -> Bool in
      if _status == s { return false }
      _status = s
      return true
    }
    switch s {
    case .upToDate, .failed, .couldntCheck, .done: once = false
    default: break
    }
    if changed { hooks.onStatus(s); publishPhone() }
  }

  /// Bytes of `version` have arrived. Only a download still on screen moves: a late report never replaces a failure or a later step.
  private func downloaded(_ version: String, _ received: Int, of size: Int) {
    let next = DownloadProgress(received: received, total: size)
    let news = statusLock.withLock { () -> Bool in
      guard case .downloading(let v, let old) = _status, v == version, next.isNews(after: old) else { return false }
      _status = .downloading(version: version, progress: next)
      return true
    }
    if news { hooks.onStatus(.downloading(version: version, progress: next)) }
  }

  /// Where the owner finds the details of a failure (the app's log, in the owner's words: the home folder as ~).
  var logPathForOwner: String { ((options.auditLogPath ?? dir + "/apply.log") as NSString).abbreviatingWithTildeInPath }

  /// `why`: the exact cause, which the window keeps behind Details.
  func fail(_ line: String, why: AutoUpdate.Failure? = nil, detail: String? = nil) {
    setStatus(.failed(line: line, logPath: logPathForOwner, cause: why.map { AutoUpdate.cause($0, detail: detail) }))
  }

  /// "Check for Updates": one check now, whatever the clock says. A second ask while one is queued or running is the same ask.
  public func checkNow() {
    let take = manualBusy.withLock { () -> Bool in
      if manualPending { return false }
      manualPending = true
      return true
    }
    guard take else { return }
    ownerAsk {
      self.manualCheckLocked(manual: true)
      self.manualBusy.withLock { self.manualPending = false }
    }
  }

  /// Left by "Update now" so the new app opens the update window again and shows the restart and the end.
  public var ownerAskedPath: String { dir + "/owner-asked" }

  /// "Update now": the owner asked for the downloaded release without the 2-hour wait and the 2-minute notice. It does NOT go in while a
  /// turn runs or the owner types: until that ends nothing moves (the code folder stays on the old commit under the old app), and then
  /// the same 2 quiet looks in a row as the automatic path, the prepare and the swap follow together. After 2 hours of waiting it gives up
  /// with nothing moved. The app's own health check right before the swap, and the one the new app passes after it, are not skipped.
  public func updateNow() {
    queue.async {
      switch self.phase {
      case .waiting where self.forced:
        self.forcedThreads.byOwner = true
        return  // already asked: a second press (the window's Install again) never restarts the thread wait
      case .waiting(let r, _, _), .notice(let r, _, _):
        let now = self.hooks.awake()
        self.forced = true
        self.forcedThreads = ForcedThreads(pressedAt: now)
        self.forcedThreads.skip = true  // #1827: Restart now only skips the grace window
        self.forcedThreads.byOwner = true
        self.graceOver = true
        self.forcedWait = QuietWait(since: now)
        self.forcedOwner = self.hooks.ownerActivity()
        self.forcedWhySaid = nil
        try? FileManager.default.createDirectory(atPath: self.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? Data().write(to: URL(fileURLWithPath: self.ownerAskedPath))
        self.audit("update_now", ["version": r.manifest.version])
        self.phase = .waiting(r, QuietWait(since: r.readyAt), notBefore: now)  // a notice that was out is withdrawn: nothing has moved
        self.setStatus(.waitingForTurn(version: r.manifest.version))
      case .final:
        if !self.forced {  // the automatic path already moved the folder: it goes on with its own looks (a second press changes nothing)
          self.forced = true
          self.graceOver = true
          self.forcedThreads = ForcedThreads(pressedAt: self.hooks.awake())
          self.forcedThreads.skip = true
        }
        self.forcedThreads.byOwner = true
      default:
        return
      }
      if self.timer == nil, self.forcedTimer == nil {
        let t = DispatchSource.makeTimerSource(queue: self.queue)
        t.schedule(deadline: .now() + self.options.quietPoll, repeating: self.options.quietPoll)
        t.setEventHandler { [weak self] in self?.forcedTimerTick() }
        self.forcedTimer = t
        t.resume()
      }
      self.tickLocked()
    }
  }

  /// `manual`: the owner clicked (`checkNow()`): a release that failed today is tried again. A request file is anyone's to write, so it
  /// runs the same check the timer would, with the same backoff.
  func manualCheckLocked(manual: Bool = false) {
    let s = hooks.settings()
    guard s.on || once else { return setStatus(.off) }
    // "Check again" after a failure: the failure is cleared and the look is made again
    statusLock.withLock { if case .failed = _status { _status = .idle } }
    reportHealthIfDue()
    if !ownsPending { guard settlePending() else { return } }
    if catchup != nil { return }  // the checkout is being brought to this app's commit: no second move
    switch phase {
    case .idle: check(feed: s.feed, manual: manual)
    case .waiting(let r, let w, _): publishWaiting(r, why: hooks.look(), looked: w.looked)
    case .notice(let r, _, _), .final(let r, _, _, _): setStatus(.ready(version: r.manifest.version))
    case .applying: break
    }
  }

  /// `talos-app update` leaves `check-now.json` in the update folder. One look: the file is claimed by renaming it (a second look, or a
  /// second Talos, finds nothing), read only if it is a small file of the owner's own, and removed whatever it says. True: do the check.
  private func claimCheckNow() -> Bool {
    let path = dir + "/" + CheckNowRequest.fileName
    var st = stat()
    guard lstat(path, &st) == 0 else { return false }
    let taken = dir + "/check-now.taken"
    try? FileManager.default.removeItem(atPath: taken)
    guard rename(path, taken) == 0 else { return false }
    defer { try? FileManager.default.removeItem(atPath: taken) }
    guard (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid(), st.st_size <= off_t(CheckNowRequest.maxBytes) else {
      audit("check_now_ignored", ["why": "not a small file of the owner's own"])
      return false
    }
    guard let d = FileManager.default.contents(atPath: taken) else { return false }
    switch CheckNowRequest.evaluate(d, now: hooks.wall()) {
    case .check:
      audit("check_now")
      return true
    case .ignore(let why):
      audit("check_now_ignored", ["why": why.rawValue])
      return false
    }
  }

  func tickLocked() {
    _ = setupUnfinished  // notes the first finish of setup (AutoUpdaterSetup.swift)
    reportHealthIfDue()
    checkStaleHelper()
    if !ownsPending { guard settlePending() else { return } }
    if once, case .idle = phase { once = false }  // Install this update's one try is over, however it ended (gave up, no folder, refused)
    let s = hooks.settings(), on = s.on || once || catchup != nil
    if !on, case .idle = phase, catchup == nil, !catchupTried {
      catchupTried = true
      catchupBegin(on: false)
    }
    if on, !ownsPending, claimCheckNow() { return manualCheckLocked(manual: false) }
    if !on { _ = claimCheckNow() }  // switched off: the request is answered by the window's own words, never left to pile up
    guard on else {
      if !saidOff { audit("off") }
      saidOff = true
      switch phase {
      case .waiting(let r, _, _), .notice(let r, _, _):
        audit("dropped", ["version": r.manifest.version, "why": UpdateWaitReason.switchedOff.logToken])
        dropDownload(r)
      case .final(let r, _, _, let ref):
        audit("dropped", ["version": r.manifest.version, "why": UpdateWaitReason.switchedOff.logToken])
        restore(r, ref: ref)
        dropDownload(r)
      case .applying: return
      case .idle: break
      }
      forced = false
      phase = .idle(next: hooks.awake())  // switched on again: a check at once
      return
    }
    saidOff = false
    let now = hooks.awake()
    if case .idle = phase, catchup == nil, !catchupTried {
      catchupTried = true
      catchupBegin(on: true)
    }
    if catchup != nil { return catchupStep(now) }
    if catchupRetryDue(now) { return catchupStep(now) }
    switch phase {
    case .idle(let next):
      if now >= next { check(feed: s.feed, automatic: true) }
    case .waiting(let ready, var wait, let notBefore):
      if forced { return forcedLook(ready, now: now) }
      guard now >= notBefore else { return }
      gateWhy = nil  // the backoff is over: the gate is asked again
      let raw = hooks.look()
      let why = autoDraftFilter(raw, now: now)
      let first = wait.looked == 0
      publishWaiting(ready, why: why, looked: wait.looked + 1)
      switch wait.look(quiet: why.isEmpty, now: now, cap: .infinity) {  // never gives up: the grace window ends the wait
      case .go:
        if graceStart != nil { return graceQuiet(ready) }  // the agents ended their turns inside the window: the warning was given
        guard gateOK(ready) else { return }
        // the notice, and the owner's activity as it is now: any change before the install postpones
        let owner = hooks.ownerActivity()
        hooks.post(AutoUpdate.noticeLine(ready.manifest.version))
        audit("notice", ["version": ready.manifest.version])
        phase = .notice(ready, until: now + options.noticeFor, owner: owner)
      case .wait, .gaveUp:
        if first, !why.isEmpty { audit("waiting", ["version": ready.manifest.version, "why": why.joined(separator: "; ")]) }
        phase = .waiting(ready, wait, notBefore: notBefore)
        if !why.contains(UpdateWaitReason.setupInUse.logToken), why.contains(where: { $0 != UpdateWaitReason.mainDraft.logToken }), graceStep(ready, now: now) { return forcedLook(ready, now: now) }  // unsent text alone keeps its own 2-hour rule
      }
    case .notice(let ready, let until, let owner):
      if let why = interrupted(owner: owner) { return postpone(ready, why: why) }
      if now >= until { prepare(ready, owner: owner) }
    case .final(let ready, var wait, let owner, let ref):
      if let why = interrupted(owner: owner) {
        restore(ready, ref: ref)
        if forced {
          // a turn began while the prepare ran: the folder is back, and the forced update goes on waiting (nothing stays moved)
          forcedBounced = true
          forcedWait.streak = 0  // the 2 hours still count from the press, however often a turn bounces it
          forcedOwner = hooks.ownerActivity()
          setStatus(.waitingForTurn(version: ready.manifest.version))
          phase = .waiting(ready, QuietWait(since: ready.readyAt), notBefore: now)
          return
        }
        return postpone(ready, why: why)
      }
      // the same rule as before the notice: `quietLooks` quiet looks in a row (`interrupted` has just made this one)
      if case .go = wait.look(quiet: true, now: now, cap: .infinity, looks: graceOver ? 1 : AutoUpdate.quietLooks) {
        // this app must pass the health check itself right before the swap: one that does not (Main stopped, the relay or the
        // network down) could not tell a bad release from its own trouble. Postponed, nothing said; the next window tries again.
        let noMain = skipsMainGates  // #1872: setup never finished and no Main is up, so there is none to be healthy or to restart
        let sdk = forced && hooks.sdkMainUp()
        guard noMain || sdk || hooks.healthy() else {
          restore(ready, ref: ref)
          return gateBackoff(ready, notHealthy: true)
        }
        // and Main must be able to restart onto the release afterwards, or every good release would fail its health gate
        guard noMain || hooks.mainCanRestart() else {
          restore(ready, ref: ref)
          return gateBackoff(ready, notHealthy: false)
        }
        syncUnfinishedFlag(noMain)  // the record says what this last look found, not what the prepare found
        guard keepBeforeSwap(ready) else {
          restore(ready, ref: ref)
          return postponeForDraftCopy(ready)
        }
        swap(ready, ref: ref)
      } else {
        phase = .final(ready, wait, owner: owner, ref: ref)
      }
    case .applying:
      break  // settled by `settlePending` once the swap has ended
    }
  }

  /// Why the update must not go on now: the owner wrote since the notice, or a look is not quiet. nil: go on.
  private func interrupted(owner: String?) -> [UpdateWaitReason]? {
    let nowOwner = hooks.ownerActivity()
    if nowOwner != owner, nowOwner != nil { return [.ownerWrote] }
    var why = hooks.look()
    if forced { why = forcedSplit(why, now: hooks.awake()).hold }  // an Update now keeps the draft, and waits on threads only so long
    else { why = autoDraftFilter(why, now: hooks.awake()) }
    return why.isEmpty ? nil : why.map(UpdateWaitReason.init(logToken:))
  }

  private func postpone(_ ready: Ready, why: [UpdateWaitReason], say: Bool = true) {
    forced = false
    audit("postponed", ["version": ready.manifest.version, "why": UpdateWaitReason.logText(why)])
    if say { hooks.post(AutoUpdate.postponedLine(ready.manifest.version)) }
    sayPostponed(ready, reasons: why)
    phase = .waiting(ready, QuietWait(since: ready.readyAt), notBefore: hooks.awake() + options.postponeFor)
  }

  func dropDownload(_ r: Ready) {
    try? FileManager.default.removeItem(atPath: (r.zip as NSString).deletingLastPathComponent)
  }

  // MARK: the check

  /// `manual`: the owner pressed (Try again, Check for Updates): a release that failed in the last day, or is paused after a rollback, is tried.
  /// `automatic`: the timer's own check: its first network failure is kept quiet and tried once more (AutoUpdaterRetry.swift).
  private func check(feed: String?, manual: Bool = false, automatic: Bool = false) {
    guard beginCheck() else { return }
    defer { endCheck() }
    let quiet = automatic && !isRetry  // read before `phase` moves
    let now = hooks.awake()
    phase = .idle(next: nextCheck(now))
    forced = false
    if !quiet { setStatus(.checking) }
    guard !options.keys.isEmpty else {
      if !saidNoKey { audit("no_release_key") }
      saidNoKey = true
      return fail(AutoUpdate.noKeyLine)
    }
    guard let running = options.appVersion else {
      audit("no_running_version")
      return fail(AutoUpdate.noKeyLine)
    }
    // a translocated copy (the download flag was left on): nothing is fetched or swapped, and the owner is told once how to fix it
    if AutoUpdate.isTranslocated(options.appPath) {
      audit("translocated")
      fail(AutoUpdate.translocatedLine)
      return sayOnce("translocated", AutoUpdate.translocatedLine)
    }
    guard let base = AutoUpdate.feedBase(feed, allowLocal: options.allowLocalFeed),
      let mURL = AutoUpdate.fileURL(base, AutoUpdate.manifestName), let sURL = AutoUpdate.fileURL(base, AutoUpdate.sigName)
    else {
      audit("bad_feed")
      return fail(AutoUpdate.badFeedLine)
    }
    audit("check")
    guard let bytes = hooks.fetch(mURL, ReleaseManifest.maxBytes, options.fetchTimeout),
      let sig = hooks.fetch(sURL, ReleaseManifest.maxSigBytes, options.fetchTimeout)
    else {
      audit("fetch_failed")
      return quiet ? retrySoon() : fail(AutoUpdate.unreachableLine)
    }
    setStatus(.checking)  // the server answered: a quiet check shows itself from here on
    let m: ReleaseManifest
    let ring = keyring()
    switch ReleaseManifest.verify(bytes, sig: sig, trust: ring) {
    case .failure(let r):
      audit("refused", ["why": "\(r)"])
      let what: AutoUpdate.Failure =
        [.badSignature, .badSignatureEncoding, .nonCanonicalSignature, .unknownKid, .retiredKid].contains(r) ? .signature : .manifest
      let line = AutoUpdate.failedLine("a new version", why: what, old: running)
      fail(line, why: what)
      return sayOnce("unsigned:" + SpecHash.hex(bytes), line)
    case .success(let v): m = v
    }
    // a rotation, signed by a key trusted now: kept (never empty), and a retired kid is refused from then on
    if let u = m.keys {
      switch ring.applying(u) {
      case .success(let next):
        if next != ring { saveKeyring(next) }
      case .failure(let why):
        audit("keys_update_refused", ["why": why.rawValue, "version": m.version])
      }
    }
    let d = m.decision(running: running)
    audit("manifest", ["version": m.version, "decision": d.rawValue])
    switch d {
    case .install: hooks.onRelease(ReleaseNotes(version: m.version, tag: m.tag))
    case .tooOld: return refuse(m, .tooOld)
    case .upToDate, .downgrade, .unknownRunning: return setStatus(.upToDate(version: running))
    }
    if !manual, AutoUpdate.skipped(skippedVersions(), version: m.version, now: hooks.wall()) {  // the owner's own press tries it once
      audit("skipped_version", ["version": m.version])
      return fail(AutoUpdate.pausedLine(m.version, old: running))
    }
    if !manual, AutoUpdate.recentlyFailed(failedRecord(), version: m.version, now: hooks.wall()) {
      audit("recently_failed", ["version": m.version])
      return fail(AutoUpdate.triedLine(m.version, old: running))
    }
    // where the swap would go: install.sh refuses system folders, so a copy there is said now, not after a wait
    let dest = (options.appPath as NSString).deletingLastPathComponent
    let canon = PathUtil.canonical(dest)
    if ["/Applications", "/System", "/Library", "/usr"].contains(where: { canon == $0 || canon.hasPrefix($0 + "/") }) {
      return refuse(m, .location)
    }
    guard let co = hooks.checkout() else {
      // a recorded clone that was never accepted is a question for the owner, not a failure, and not held against this release
      // (accepting it lets the next check go ahead at once). The question is put every time a check meets it: what the owner has
      // answered or put off is the app's to remember (it is shown from memory, so a relaunch must be able to ask again)
      if let clone = hooks.unacceptedClone() {
        audit("awaiting_clone_acceptance", ["version": m.version])
        hooks.offerClone(clone, m.version)
        sayOnce(m.version + "|awaiting_clone_acceptance", AutoUpdate.cloneNeedsOKLine(clone))
        return setStatus(.needsAllow(version: m.version, clone: clone))
      }
      // the Keychain could not answer: that is not a "no", so no question is asked; the owner is told, and the log has it
      if let why = hooks.keychainProblem() {
        audit("clone_keychain_unreadable", ["version": m.version])
        return fail(why)
      }
      return refuse(m, .checkout)
    }
    // the apply script's own look at the checkout comes before any git call of ours in it
    guard stageScript(for: co) else { return refuse(m, .install) }
    if let why = preflight(co) { return refuse(m, why) }
    // the release's public commit, fetched now (nothing moves): the swap later needs no network for the code
    guard fetchCommit(co, m.gitSha) else {
      audit("commit_not_fetched", ["version": m.version])
      return quiet && mayFetchCommit ? clearAndRetrySoon() : refuse(m, .commit)
    }
    // the zip, into a folder of the updater's own, from the same feed as the manifest
    let folder = dir + "/" + m.version
    try? FileManager.default.removeItem(atPath: folder)
    do {
      try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      chmod(dir, 0o700)
    } catch {
      return audit("no_folder")
    }
    let zip = folder + "/" + m.zipName
    let version = m.version, size = m.size  // the size is the signed manifest's, so it is known before the first byte
    setStatus(.downloading(version: version, progress: DownloadProgress(received: 0, total: size)))
    let progress: @Sendable (Int) -> Void = { [weak self] in self?.downloaded(version, $0, of: size) }
    guard let zURL = AutoUpdate.fileURL(base, m.zipName), hooks.download(zURL, zip, size, options.downloadTimeout, progress) else {
      try? FileManager.default.removeItem(atPath: folder)
      audit("download_failed", ["version": m.version])
      return quiet ? clearAndRetrySoon() : fail(AutoUpdate.downloadFailedLine)
    }
    setStatus(.verifying(version: version))
    guard Self.fileSize(zip) == m.size, Self.sha256(zip) == m.zipSha256 else {
      try? FileManager.default.removeItem(atPath: folder)
      return refuse(m, .sha256)
    }
    // the checkout's own install.sh is never run: HEAD must be in the release's history, and the script that checks the zip is the
    // RELEASE commit's (read out of the object store by a hardened `git show`), not a file an agent could have edited in the folder
    if let why = historyProblem(co, m.gitSha) {
      try? FileManager.default.removeItem(atPath: folder)
      return refuse(m, why)
    }
    guard let install = extractInstallScript(co, m.gitSha, into: folder) else {
      try? FileManager.default.removeItem(atPath: folder)
      return refuse(m, .checkout)
    }
    // (install.sh finds dirname, tr, cat and more by name: the fixed environment keeps the login PATH's folders out of it)
    guard let checkEnv = applyEnv(deps: false) else {
      try? FileManager.default.removeItem(atPath: folder)
      return refuse(m, .checkout)
    }
    let r = hooks.run(
      ["/bin/bash", install, "--from-release", zip, "--sha256", m.zipSha256, "--team", m.teamId, "--check-only"], checkEnv,
      options.checkTimeout)
    guard r.ok else {
      try? FileManager.default.removeItem(atPath: folder)
      audit("app_check_failed", ["exit": "\(r.status)", "timed_out": r.timedOut ? "1" : "0", "said": String(r.err.suffix(300))])
      return refuse(m, AutoUpdate.installFailure(exit: r.status), space: AutoUpdate.spaceDetail(fromInstallError: r.err))
    }
    audit("ready", ["version": m.version])
    // the 2 hours count from here, the moment it could have gone
    let at = hooks.awake()
    let ready = Ready(manifest: m, zip: zip, checkout: co, dest: dest, checkedAt: now, readyAt: at)
    draftWatch = DraftWatch()  // a new release starts its own count
    phase = .waiting(ready, QuietWait(since: at), notBefore: at)
    lastRelayLook = -.infinity
    publishWaiting(ready, why: hooks.look(), looked: 0)
  }

  /// The window's words while a downloaded release waits: the relay first (the owner has a step to take), then the quiet rule.
  /// A failure the owner has not seen yet stays until they act.
  private func publishWaiting(_ r: Ready, why: [String], looked: Int) {
    if case .failed = status { return }
    let now = hooks.awake()
    if now - lastRelayLook >= 300 {
      lastRelayLook = now
      relayBehindNow = relayBehind(r)
    }
    let v = r.manifest.version
    if let relay = relayBehindNow {
      setStatus(.relayBehind(version: v, relay: relay, app: r.manifest.gitSha, why: why))
    } else if !why.isEmpty {
      setStatus(.waitingForQuiet(version: v, why: why))
    } else if let g = gateWhy {
      setStatus(.postponed(version: v, why: g))  // a look from the window must not say "ready" while the app's own gate holds it (#1872)
    } else {
      setStatus(.ready(version: v))
    }
  }

  /// The relay's build when it is provably older than the release (its commit is in the clone and is an ancestor of the release's);
  /// nil when it is the same or newer, cannot be read, or cannot be placed (no claim is made about a build this clone does not know).
  private func relayBehind(_ r: Ready) -> String? {
    guard let build = hooks.relayBuild(), let hex = AutoUpdate.relayHex(build) else { return nil }
    let sha = r.manifest.gitSha.lowercased()
    if sha.hasPrefix(hex) || hex.hasPrefix(sha) { return nil }
    guard preflight(r.checkout) == nil else { return nil }  // a folder that is not a plain clone is not asked anything
    guard gitRun(r.checkout, ["cat-file", "-e", hex + "^{commit}"], timeout: 30)?.ok == true else { return nil }
    return gitRun(r.checkout, ["merge-base", "--is-ancestor", hex, sha], timeout: 30)?.ok == true ? build : nil
  }

  /// A failed release: said once per version and reason, and not tried again for a day.
  private func refuse(_ m: ReleaseManifest, _ why: AutoUpdate.Failure, space: String? = nil) {
    audit("refused", ["version": m.version, "why": why.rawValue])
    noteFailed(m.version)
    let line = AutoUpdate.failedLine(m.version, why: why, old: options.appVersion ?? "this version", detail: space)
    fail(line, why: why, detail: why == .dirty ? dirtyDetail : nil)
    sayOnce(m.version + "|" + why.rawValue, line)
  }

  /// A line said once per key (a check runs about every hour); the log has every one.
  func sayOnce(_ key: String, _ line: String) {
    var said = (FileManager.default.contents(atPath: saidPath).flatMap { try? JSONSerialization.jsonObject(with: $0) } as? [String: Any]) ?? [:]
    if said[key] != nil { return }
    said[key] = ISOTime.string(hooks.wall())
    if said.count > 50 { said = [key: said[key]!] }
    if let d = try? JSONSerialization.data(withJSONObject: said, options: [.sortedKeys]) {
      try? AtomicFile.write(d, to: saidPath, mode: 0o600)
    }
    (hooks.postKept ?? hooks.post)(line)
  }

  /// git by full path, looked for once (`Options.gitPath` names one for a test).
  lazy var resolvedGit: String? = options.gitPath ?? HardenedGit.resolve()

  // MARK: the prepare, the last look and the swap

  /// After the notice: the checkout moves to the release's commit and its packages install (the app waits), then the last look.
  func prepare(_ r: Ready, owner: String?) {
    let m = r.manifest
    guard gateOK(r) else { return }  // before anything moves (the owner's Update now, and every other way in)
    phase = .idle(next: nextCheck(r.checkedAt))
    setStatus(.preparing(version: m.version))
    // a copy of the script: the checkout it moves may hold the original. Its --preflight comes before any git call of ours in the checkout
    guard stageScript(for: r.checkout) else { return refuseApply(m, .install) }
    if let why = preflight(r.checkout) { return refuseApply(m, why) }
    guard let head = git(r.checkout, ["rev-parse", "HEAD"]) else { return refuseApply(m, .checkout) }
    let ref = git(r.checkout, ["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? head
    for f in [resultPath, preparePath] { try? FileManager.default.removeItem(atPath: f) }
    // written before the checkout moves: a launch after a crash from here on finds it and puts the checkout back
    var p = AutoUpdate.Pending(
      version: m.version, old_version: options.appVersion ?? "", checkout: r.checkout, old_ref: ref, old_head: head, helper_pid: 0,
      started_at: ISOTime.string(hooks.wall()))
    p.commit = m.gitSha
    if skipsMainGates { p.setup_unfinished = true }  // the new app proves itself without Main, if it still finds none (#1872)
    guard writePending(p) else { return refuseApply(m, .install) }
    phase = .final(r, QuietWait(), owner: owner, ref: ref)  // owned from here: `settlePending` leaves it alone
    let out = runApply(
      ["--prepare", "--checkout", r.checkout, "--commit", m.gitSha, "--version", m.version, "--release-version", m.version, "--repo-url", options.repoURL, "--result", preparePath],
      deps: true,
      timeout: options.prepareTimeout)
    let res = readResult(preparePath)
    guard out.ok, res?.ok == true else {
      // the script puts the checkout back itself; when it could not say so, the app does. 20: refused, nothing moved, so no file is touched
      let back = checkedBack(p, restore: res?.restored != true && out.status != 20)
      if back { removePending() }
      phase = .idle(next: nextCheck(r.checkedAt))
      let why = res?.why.flatMap(AutoUpdate.Failure.init(rawValue:)) ?? (out.timedOut ? .deps : .checkout)
      if back { refuseApply(m, why) } else {  // not back: the repair line is the only one said
        audit("apply_refused", ["version": m.version, "why": why.rawValue])
        noteFailed(m.version)
        keepForRepair(p)
      }
      return
    }
    audit("prepared", ["version": m.version, "commit": String(m.gitSha.prefix(12))]); startFinalLooks()
  }

  /// The swap, in a session of its own (it quits this app).
  private func swap(_ r: Ready, ref: String) {
    let m = r.manifest
    let argv = swapArgv(r, ref: ref)
    // the checkout must be on the release's commit right now (an agent could have moved it since the prepare): else nothing starts
    var headWhy: AutoUpdate.Failure? = preflight(r.checkout)
    if headWhy == nil, git(r.checkout, ["rev-parse", "HEAD"])?.lowercased() != m.gitSha.lowercased() { headWhy = .checkout }
    if let why = headWhy {
      // `restore` drops the pending record only when the way back worked: otherwise it stays and the next look settles it again
      restore(r, ref: ref)
      hooks.draftSettled(m.version, .neverStarted)  // nothing quit: the text is still in Main's box
      phase = .idle(next: nextCheck(r.checkedAt))
      // after the prepare the folder is on the new version's code: a folder that cannot be put back has its own words
      return why == .checkoutConfig ? refuseMoved(m, pending: readPending()) : refuseApply(m, why)
    }
    if forced && hooks.sdkMainUp() { hooks.post(AutoUpdate.sdkRestartLine) }  // the preflight passed: only the spawn can still refuse
    writeRestartedList(m.version)  // the background-helper threads in a turn right now; cleared if the spawn refuses
    if let guardEnv = applyEnv(deps: true) { armGuard(argv, env: guardEnv) }  // AutoUpdaterGuard.swift
    guard var p = readPending(), let swapEnv = applyEnv(deps: true), let pid = hooks.spawn(argv, swapEnv, dir + "/apply.log") else {
      clearRestartedList()
      restore(r, ref: ref)
      hooks.draftSettled(m.version, .neverStarted)  // nothing quit: the text is still in Main's box
      phase = .idle(next: nextCheck(r.checkedAt))
      return refuseApply(m, .install)
    }
    p.helper_pid = pid
    p.bridge_on_target = !hooks.bridgeNotOn(m.gitSha); p.helper_on_target = hooks.helperRunsCommit(m.gitSha)  // #1871: seen now, before the swap
    p.helper_started = hooks.processStart(pid); p.main_runtime = hooks.mainOnSdk() ? "sdk" : "cli"  // what Main ran as at the swap
    // the swap's own start, not the prepare's: only what started after this counts as restarted by it
    p.started_at = ISOTime.string(hooks.wall())
    _ = writePending(p)
    stopAskedAt = nil
    audit("applying", ["version": m.version, "pid": "\(pid)", "from": options.appVersion ?? ""])
    setStatus(.restarting(version: m.version))
    phase = .applying(pid: pid)
  }

  /// The checkout back where it was (`--restore`), its packages installed again.
  private func restore(_ r: Ready, ref: String) {
    let out = runApply(
      ["--restore", "--checkout", r.checkout, "--commit", r.manifest.gitSha, "--to", ref, "--repo-url", options.repoURL, "--release-version", r.manifest.version, "--result", dir + "/restore.json"], deps: true,
      timeout: options.prepareTimeout)
    audit("restore", ["ok": out.ok ? "1" : "0", "exit": "\(out.status)"])
    // called only while this process owns the record; one that could not be put back stays, and the next look settles it
    if out.ok { removePending() }
  }

  private func refuseApply(_ m: ReleaseManifest, _ why: AutoUpdate.Failure) {
    audit("apply_refused", ["version": m.version, "why": why.rawValue])
    noteFailed(m.version)
    let line = AutoUpdate.failedLine(m.version, why: why, old: options.appVersion ?? "this version")
    fail(line, why: why, detail: why == .dirty ? dirtyDetail : nil)
    sayOnce(m.version + "|" + why.rawValue, line)
  }

  /// True when nothing is pending (any more). A pending update is settled at most once: its record goes when its line is posted.
  func settlePending(retryRepair: Bool = false) -> Bool {
    if let h = repairHold { return retryRepair ? repairAgain(h) : holdForRepair(h) }  // held in memory too: a disk that cannot be written
    guard FileManager.default.contents(atPath: pendingPath) != nil else {
      if !restartedRetried, let v = options.appVersion { restartedRetried = true; settleRestartedThreads(version: v) }  // lines that failed once: one more try
      return true
    }
    guard let p = readPending() else {
      audit("pending_unreadable")
      removePending()
      return true
    }
    if p.repair == true { return retryRepair ? repairAgain(p) : holdForRepair(p) }  // AutoUpdaterRepair.swift
    let result = readResult(resultPath)
    let alive = swapAlive(p, result: result) || guardAlive  // AutoUpdaterClock.swift, AutoUpdaterGuard.swift
    let healthy = FileManager.default.fileExists(atPath: healthPath(p.version))
    var failedVersion: String?
    var back = true  // the app and the code are together again (checked, not assumed)
    switch AutoUpdate.settle(pending: p, result: result, running: options.appVersion, helperAlive: alive, healthy: healthy) {
    case .waiting:
      setStatus(.restarting(version: p.version))
      return false
    case .updated:
      audit("updated", ["version": p.version, "from": p.old_version])
      noteKitWarning(result, version: p.version)  // before the line: the warning row first (AutoUpdaterRecords.swift)
      (hooks.postKept ?? hooks.post)(AutoUpdate.updatedLine(p.version, restarted: p.restartedMain, stoppedWork: stoppedWork(p)))
      sayKitWarning(result, version: p.version)
      settleRestartedThreads(version: p.version, from: p.old_version)
      hooks.draftSettled(p.version, .updated)
      setStatus(.done(version: p.version))
    case .failed(let why, let restore):
      if p.moved_untrusted == true {  // told already, when the swap was refused: nothing more is said or tried
        audit("moved_untrusted_closed", ["version": p.version])
        break
      }
      failedVersion = p.version
      clearRestartedList()  // rolled back or never completed: nothing was restarted by this attempt
      back = checkedBack(p, restore: restore)
      audit("failed", ["version": p.version, "why": failureCause(p, why), "result": result == nil ? "none" : "read"])
      noteFailed(p.version)
      let old = p.old_version.isEmpty ? (options.appVersion ?? "the previous version") : p.old_version
      switch why {
      case .unhealthy:
        // the previous app is back; Main may still run the release's bridge (the new app restarted it onto it): back onto the
        // checkout's code too, before the line, or the line says how to finish
        var line = AutoUpdate.unhealthyLine(p.version, old: old)
        if readableForRestore(p.checkout), let head = git(p.checkout, ["rev-parse", "HEAD"]), hooks.bridgeNotOn(head) {
          let r = hooks.restartMainOnto(head)
          audit("rollback_restart_main", ["answer": "\(r)"])
          if r == .notYet {
            let now = hooks.awake()
            goingBackSince = goingBackSince ?? now
            if now - (goingBackSince ?? now) < 300 { return false }  // Main starting, or someone typing: settled at a later look
          }
          if r == .refused || r == .notYet { line = AutoUpdate.restartByHandLine(line) }
        }
        goingBackSince = nil
        // the health gate put the previous app back: this version is skipped for a week
        skip(p.version)
        if back { failUnhealthy(line, p); sayOnce(p.version + "|" + why.rawValue, line) }  // not back: the repair line is the only one
      case .rollbackFailed:
        skip(p.version)
        let line = AutoUpdate.rollbackFailedLine(p.version, old: old)
        if back { fail(line); sayOnce(p.version + "|" + why.rawValue, line) }
      default:
        let line = AutoUpdate.failedLine(p.version, why: why, old: options.appVersion ?? p.old_version)
        if back { fail(line, why: why); sayOnce(p.version + "|" + why.rawValue, line) }
      }
    }
    // after any rollback restart of Main above: a swap that started and failed may have restarted Main, so the copy is OFFERED, not dropped
    if let v = failedVersion { hooks.draftSettled(v, .triedAndFailed) }
    if !back { return keepForRepair(p) }  // the record stays: removing it would forget the app and the code disagree
    clearUpdateFiles(p)
    stopAskedAt = nil
    phase = .idle(next: nextCheck(hooks.awake()))
    return true
  }
}
