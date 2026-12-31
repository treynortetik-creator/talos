import AppKit
import Foundation
import Network
import OSLog
import os
import TalosDesktopCore
import TalosSupervisor

/// The app's own updater (`AutoUpdater`), hung on the controller: desktop.json's switch and feed, the clone the app uses, the quiet rule
/// (Main and every thread session quiet, and no background work under any of their panes), and the line into the default thread.
extension SupervisorController {
  /// Runs the updater's timer (the automatic checks and installs) and asks the "Allow Talos to update itself?" question: only for a set-up
  /// Talos, at launch or the moment setup finishes. Safe to call again; every part is done once.
  func startAutoUpdater() {
    guard !supervisor.status.configUnreadable else { return }
    _ = rebuildUpdaterIfHomeMoved()
    prepareAutoUpdater()
    wireClonePrompts()
    guard !autoUpdaterStarted else { return }
    autoUpdaterStarted = true
    autoUpdater?.start()
    observeWakeForUpdater()
  }

  /// A Mac that slept through a release looks for it soon after it wakes. The updater is asked for at each wake: it can be rebuilt.
  private func observeWakeForUpdater() {
    guard updaterWakeObserver == nil else { return }
    updaterWakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.autoUpdater?.wake() }
    }
  }

  /// The updater was built for the Talos home that was in force then (its update folder, status file and swap record live there). Setup
  /// (Import, Adopt) can change that home; a later check, update and health gate must use the new one. Rebuilt when the home moved,
  /// with its timer started again if it was running; not while an update is waiting, being fetched or going in (its record is in the
  /// old home), in which case the next look tries again. True when it was rebuilt.
  @discardableResult
  func rebuildUpdaterIfHomeMoved() -> Bool {
    guard let old = autoUpdater, !supervisor.status.configUnreadable else { return false }
    let wanted = Self.talosHome(cfg: supervisor.currentConfig(), env: launchEnv)
    guard wanted != autoUpdaterHome else { return false }
    guard old.retireIfFree() else { return false }  // its status alone does not say a check runs: the timer's own check is quiet
    let wasStarted = autoUpdaterStarted
    old.stop()
    autoUpdater = nil
    autoUpdaterStarted = false
    clonePromptsWired = false  // its folders to refuse were worked out from the old home
    prepareAutoUpdater()
    if wasStarted { startAutoUpdater() }
    return true
  }

  /// The folders no recorded clone may live in, and the watch that asks about a clone nobody accepted. Idempotent, and never skipped by
  /// the updater having been built earlier (`prepareAutoUpdater` runs first): without `unsafe` an unsafe folder could be accepted.
  func wireClonePrompts() {
    guard !clonePromptsWired else { return }
    clonePromptsWired = true
    let sup = supervisor
    let c = sup.currentConfig()
    let home = Self.talosHome(cfg: c, env: launchEnv)
    CloneConfirmCenter.shared.unsafe = { [home, c] in Self.unsafeFolders(home: home, cfg: c) }
    CloneConfirmCenter.shared.setupRuns = { [weak self] in
      OnboardingMarker.isNeeded(configured: self?.configured ?? true, pending: OnboardingMarker.isPending(home: NSHomeDirectory()))
    }
    let look = cloneLook()
    let log = Logger(subsystem: "app.talos.desktop", category: "allow-updates")
    AllowUpdatesWatch.start {
      let l = look()
      if case .keychainUnreadable(let s) = l { log.error("keychain unreadable for the accepted clone (status \(s, privacy: .public)); not asking") }
      if case .ask(let clone) = l { return clone }
      return nil
    }
  }

  private nonisolated static func unsafeFolders(home: String, cfg: DesktopConfig) -> [String] {
    [home, cfg.expandedAgentDir(home: NSHomeDirectory()), supportDir, NSTemporaryDirectory(), "/tmp"]
  }

  /// A recorded clone nobody accepted: the owner is asked, never assumed. Not asked when automatic updates are off, nor when the
  /// Keychain could not be read (that is not a "no": it is said in the update window).
  private func cloneLook() -> @Sendable () -> AllowUpdatesLook {
    let sup = supervisor
    let home = Self.talosHome(cfg: sup.currentConfig(), env: launchEnv)
    return {
      guard !sup.status.configUnreadable else { return .nothing }
      let c = sup.currentConfig()
      guard c.autoUpdate else { return .nothing }
      let unsafe = Self.unsafeFolders(home: home, cfg: c)
      return AllowUpdatesLook.make(
        record: AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: NSHomeDirectory())), read: KeychainCloneAcceptance().read(),
        unsafe: unsafe)
    }
  }

  /// Builds the updater without starting its timer, so "Check for Updates" can look at the release feed from the first launch on:
  /// before sign-in, with no agent running and with automatic updates off. Nothing is downloaded or installed until the timer runs
  /// (a set-up Talos).
  func prepareAutoUpdater() {
    guard autoUpdater == nil else { return }
    let sup = supervisor
    let box = workerBox
    let env = launchEnv
    let cfg = sup.currentConfig()
    let home = Self.talosHome(cfg: cfg, env: env)
    autoUpdaterHome = home
    var o = AutoUpdater.Options(
      talosHome: home, appPath: Bundle.main.bundlePath,
      appVersion: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String, keys: ReleaseTrust.keys)
    o.auditLogPath = Self.auditPath
    o.bundledCommit = Bundle.main.object(forInfoDictionaryKey: "TalosSourceCommit") as? String
    o.bundledSourceSHA256 = Bundle.main.object(forInfoDictionaryKey: "TalosSourceSHA256") as? String
    o.applyScript = Bundle.main.path(forResource: "auto-update-apply", ofType: "sh")
    o.installScript = Bundle.main.path(forResource: "install", ofType: "sh")
    let configPath = Self.configPath
    // `stale`: the launch catch-up's look, where a thread session's stale hold falls through (#1484)
    let lookAll: @Sendable (Double?) -> [String] = { stale in
      var why: [UpdateWaitReason] = []
      var threadPanes: [Int32] = []
      if let m = box.manager {
        let w = m.autoUpdateLook(staleHoldAfter: stale)
        why += w.notQuiet
        threadPanes += w.panes
      }
      let main = sup.autoUpdateLook()
      why += main.notQuiet
      // the agent on the SDK is idle to the look above: its own turn files tell whether Main or an SDK thread is working
      if HelperRecord.sdkBusy(home: home), !why.contains(.mainBusy) { why.append(.mainBusy) }
      // an SDK thread has no pane to look under: its own file says whether it runs background work, which the helper's restart would end
      why += SdkWorkers.withBackgroundWork(talosHome: home).map(UpdateWaitReason.threadBackgroundWork)
      // background work is told apart by whose pane it runs under: an Update now waits for both (Main's and a thread's, up to the same 2 hours), and only Update now anyway skips a thread's
      why += ProcTable.waitReasons(mainPane: main.pane, threadPanes: threadPanes)
      // a person in the middle of setup: no swap under them (every look before the swap comes through here)
      let user = NSHomeDirectory()
      let unfinished = OnboardingMarker.isNeeded(
        configured: FileManager.default.fileExists(atPath: configPath), pending: OnboardingMarker.isPending(home: user))
      if SetupActivity.shared.holdsUpdate(unfinished: unfinished) { why.append(.setupInUse) }
      return why.map(\.logToken)
    }
    let looks = AutoUpdater.Hooks.looks(lookAll)
    var hooks = AutoUpdater.Hooks(
      settings: {
        // a desktop.json that cannot be read is never "on": the defaults stand in for it only so the app can say so
        guard !sup.status.configUnreadable else { return (false, nil) }
        let c = sup.currentConfig()
        return (c.autoUpdate, c.updateFeedUrl)
      },
      checkout: {
        let plist = Bundle.main.object(forInfoDictionaryKey: "TalosCheckout") as? String
        let c = sup.currentConfig()
        let unsafe = Self.unsafeFolders(home: home, cfg: c)
        // a recorded clone is used only when its path was accepted (the owner's yes, or this app's own after making it)
        return AgentFolderSetup.updaterCheckout(
          stamped: plist, record: AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: NSHomeDirectory())),
          accepted: KeychainCloneAcceptance().accepted(), unsafe: unsafe)
      },
      look: looks.look,
      post: { text in sup.postAutoUpdateLine(text) },
      env: { box.manager?.loginEnvironment() ?? env })
    hooks.postKept = { text in sup.postAutoUpdateLine(text, keep: true) }
    hooks.catchupLook = looks.catchup
    // #2115: before an install on a Mac short of memory, Talos frees what it holds itself
    hooks.freeMemory = { UpdateMemory.freePercent() }
    hooks.parkIdleThreads = {
      // no answer from the bridge: nobody knows which thread waits for the owner, so none is parked
      if let waiting = sup.restIdleThreads() { box.manager?.parkIdleForMemory(except: waiting) }
    }
    hooks.restBrowser = { sup.restManagedBrowser() }
    hooks.wakeBrowser = { sup.wakeManagedBrowser() }
    hooks.stopStrayBuilds = { checkout in box.manager?.stopStrayBuilds(checkout: checkout) }
    hooks.threadName = { id in box.manager?.displayName(ofThread: id) ?? id }
    hooks.postToThread = { id, text in sup.postToThread(id, text: text) != .failed }
    let look = cloneLook()
    hooks.unacceptedClone = {
      if case .ask(let clone) = look() { return clone }
      return nil
    }
    hooks.keychainProblem = {
      if case .keychainUnreadable(let s) = look() { return AllowUpdatesCopy.keychainUnreadable(s) }
      return nil
    }
    hooks.offerClone = { clone, version in Task { @MainActor in CloneConfirmCenter.shared.request(clone, version: version) } }
    // the owner's newest message, as the live bridge last wrote it: a change during the 2-minute notice postpones the update
    hooks.ownerActivity = { BridgeStatus.decode(FileManager.default.contents(atPath: home + "/status.json") ?? Data())?.lastOwnerAt }
    // the health gate: this app (the new version, once a pending update names it) reports healthy once Main runs under its supervisor
    // and the live bridge is on the relay
    let status: @Sendable () -> BridgeStatus? = { BridgeStatus.decode(FileManager.default.contents(atPath: home + "/status.json") ?? Data()) }
    // launchctl goes through the helper host's `run`, the one seam a test replaces (a GUI test never reaches the real launchctl)
    let hostRun = SuperviseAgentHost.shared.run
    // after an update: the bridge must run the release's commit, have started after the swap, and be this app's Main's own (its
    // process the supervisor's child or below it, on a tmux host and a direct one alike)
    hooks.healthyAfterUpdate = { commit, since in
      let prior = AutoUpdate.priorProof(FileManager.default.contents(atPath: home + "/" + AutoUpdate.folder + "/pending.json"), commit: commit)
      let b = status()
      let main = sup.status.childPid
      let under = b.map { AutoUpdateWiring.descends($0.pid, from: main) } ?? false
      // on the SDK the helper and SDK Main's child must have started after the swap (#1449), not only be up
      let sdk: AutoUpdate.SdkProof? =
        sup.status.mainRuntime == .sdk
        ? AutoUpdate.SdkProof(
          mainUp: sup.status.sdkMainUp, helperStart: SuperviseAgentRunner.helperStart(via: hostRun),
          mainStart: AutoUpdateWiring.sdkMainChildStart(home: home))
        : nil
      return AutoUpdate.healthyAfterUpdate(
        mainRunning: sup.status.phase == .running, bridge: b, now: Date(), pidAlive: { kill($0, 0) == 0 || errno == EPERM },
        commit: commit, since: Date(timeIntervalSince1970: since), bridgeUnderMain: under, sdk: sdk,
        bridgeWasOnTarget: prior.bridge, helperWasOnTarget: prior.helper,
        fellBackFromSdk: prior.onSdk && sup.status.mainFellBack)
    }
    hooks.mainOnSdk = { sup.status.mainRuntime == .sdk }
    hooks.bridgeNotOn = { head in AutoUpdate.bridgeOnOlderCode(status(), commit: head) }
    // on the SDK nothing of this app runs Main: the launchd helper is kickstarted instead (#1449), once per commit
    let helper = SdkHelperRestarter(via: hostRun)
    let hold = SuperviseAgentHost.shared.launchInstall  // #2428: no kickstart while this launch's install may be moving the job
    helper.installing = { hold.holds }
    hooks.restartWaiting = { sup.status.mainRuntime == .sdk && helper.waiting }
    // the first look comes once the launch's install has ended and the runtime reads sdk (only that look restarts the helper); 5 s is the fallback
    hooks.firstLookReady = { hold.ended && sup.status.mainRuntime == .sdk }
    hooks.restartMainOnto = { head in sup.status.mainRuntime == .sdk ? helper.restart(for: head) : sup.restartMain(onto: head) }
    hooks.startFailedMain = { sup.startFailedMain() }
    // CLI mode: the launchd helper (thread sessions) is kickstarted too and proved by its own start time; on the SDK restartMainOnto is that kickstart
    hooks.restartHelperOnto = { head in sup.status.mainRuntime == .sdk ? .notNeeded : helper.restartIfRunning(for: head) }
    // #1806: a kit put in place by hand leaves the SDK helper on the code it started with; at launch it is kicked onto the kit's head
    hooks.restartStaleHelper = { head in helper.restartIfStale(head: head, record: HelperRecord.read(home: home)) }
    hooks.kickHelperForSwitch = { head in
      helper.restartForSwitch(head: head, record: HelperRecord.read(home: home), busy: HelperRecord.sdkBusy(home: home))
    }
    hooks.helperBusy = { HelperRecord.sdkBusy(home: home) }
    hooks.helperRunsCommit = { head in sup.status.mainRuntime == .sdk && helper.runsCommit(head: head, record: HelperRecord.read(home: home)) }
    hooks.helperStartedAfter = { since in sup.status.mainRuntime == .sdk ? true : helper.startedAfter(Date(timeIntervalSince1970: since)) }
    hooks.sdkMainUp = { sup.status.mainRuntime == .sdk && sup.status.sdkMainUp }
    // on the SDK this app never restarts Main: the launchd helper must be loaded and running, or the restart after the swap has nothing
    // to kick (Main under another supervisor would roll every update back)
    hooks.mainCanRestart = {
      guard sup.status.mainRuntime == .sdk else { return sup.mainCanRestartForUpdate() }
      if case .running = SuperviseAgentRunner.state(via: hostRun) { return true }
      return false
    }
    hooks.restartMainForUpdate = { commit in
      guard sup.status.mainRuntime == .sdk else {
        if AutoUpdate.bridgeOnOlderCode(status(), commit: commit) { _ = sup.restartMain(onto: commit) }
        return
      }
      helper.restartForUpdate(commit: commit, bridgeOnOlderCode: AutoUpdate.bridgeOnOlderCode(status(), commit: commit)) {
        sup.postAutoUpdateLine(AutoUpdate.helperRestartFailedLine)
      }
    }
    // #1872: setup has finished here once Main's first start is done. Not status.json: a Mac stuck before sign-in still runs a bridge that
    // writes it. A Mac that works today is done at its next tick with Main up; until then it is treated as unfinished (it was stuck anyway).
    hooks.setupDone = { FirstStartCheck.state(sup.status).isDone }
    hooks.mainIsUp = {
      AutoUpdate.mainRunningForHealth(onSdk: sup.status.mainRuntime == .sdk, sdkMainUp: sup.status.sdkMainUp, phaseRunning: sup.status.phase == .running)
    }
    let mainIsUp = hooks.mainIsUp
    hooks.healthy = { AutoUpdate.healthy(mainRunning: mainIsUp(), bridge: status(), now: Date(), pidAlive: { kill($0, 0) == 0 || errno == EPERM }) }
    // what the update window and the menu show: every step the updater takes
    hooks.onStatus = { s in Task { @MainActor in UpdateController.shared.apply(s) } }
    hooks.onRelease = { n in Task { @MainActor in UpdateController.shared.notes.known = n } }
    hooks.draftPlan = { sup.draftPlanForUpdate() }
    hooks.draftFingerprint = { sup.draftFingerprintForUpdate() }
    hooks.draftPartial = { sup.draftIsPartialForUpdate() }
    hooks.keepDraft = { version in sup.keepDraftForUpdate(version: version) }
    hooks.draftSettled = { version, outcome in
      Task { @MainActor in DraftNoticeCenter.shared.settled(version: version, outcome: outcome) }
    }
    hooks.offline = { AutoUpdateWiring.isOffline() }
    // the build the relay serves now (its /healthz `version`): an answer at all says that the relay is there
    hooks.relayBuild = {
      let c = sup.currentConfig()
      guard
        let relay = RelayConfig.resolve(
          configured: c.relayUrl, configEnv: c.env, processEnv: ProcessInfo.processInfo.environment, userHome: NSHomeDirectory(),
          read: { try? String(contentsOfFile: $0, encoding: .utf8) })
      else { return nil }
      guard let d = CappedFetch.data(relay.url.appending(path: "healthz"), 16_384, 8) else { return nil }
      return AutoUpdateWiring.relayVersion(d)
    }
    let u = AutoUpdater(options: o, hooks: hooks)
    autoUpdater = u
    sup.setSdkSwitchPrep { [weak u] in u?.prepareSdkSwitch() ?? .ready }
    sup.setUpdateGate { [weak u] in u?.healthGateOpen() ?? false }
    // every kickstart of the SDK helper is a new start attempt: only its own give-up counts (R1-2), so the ask is stamped at the kick
    helper.beforeKick = { [weak u] in
      u?.noteHelperKick()
      sup.noteSdkStartAsked(startId: SdkMainStop.anyStartId(of: FileManager.default.contents(atPath: home + "/" + SdkMainStop.statusFile)))
    }
    Task { @MainActor in
      UpdateController.shared.updater = u
      DraftNoticeCenter.shared.path = { sup.draftNotePath }
      DraftNote.expire(path: sup.draftNotePath)
      UpdateController.shared.isSetUp = { [weak self] in self?.configured ?? false }
      UpdateController.shared.probe = { u.probe() }
      UpdateController.shared.updatesAreOn = { !sup.status.configUnreadable && sup.currentConfig().autoUpdate }
      UpdateController.shared.apply(u.status)
    }
  }
}

enum AutoUpdateWiring {
  /// True when the Mac has no network path at all right now (asked only after a fetch failed; at most one second).
  static func isOffline() -> Bool {
    let monitor = NWPathMonitor()
    let got = DispatchSemaphore(value: 0)
    let result = OSAllocatedUnfairLock(initialState: NWPath.Status?.none)
    monitor.pathUpdateHandler = { p in
      result.withLock { $0 = p.status }
      got.signal()
    }
    monitor.start(queue: DispatchQueue(label: "app.talos.update-offline"))
    defer { monitor.cancel() }
    guard got.wait(timeout: .now() + 1) == .success else { return false }
    return result.withLock { $0 } == .unsatisfied
  }

  /// `version` from a relay's /healthz answer (`{"ok": true, "version": "..."}`); nil for anything else. One line, at most 80 characters.
  static func relayVersion(_ body: Data) -> String? {
    guard let o = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any], o["ok"] as? Bool == true,
      let v = o["version"] as? String
    else { return nil }
    let t = v.trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty || t.count > 80 || t.contains(where: \.isNewline) ? nil : t
  }

  /// When SDK Main's child process started: its pid from `run/main-sdk-live`; nil when the file or the process cannot be read.
  static func sdkMainChildStart(home: String) -> Date? {
    guard let d = FileManager.default.contents(atPath: home + "/" + MainSdkLive.file),
      let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any], let pid = o["pid"] as? Int, pid > 0, pid < Int(Int32.max),
      let p = ProcessInspect.basic(Int32(pid))
    else { return nil }
    return Date(timeIntervalSince1970: p.startTime)
  }

  /// `pid` is `ancestor` or below it (its parents walked, at most 32 levels).
  static func descends(_ pid: Int32, from ancestor: Int32?) -> Bool {
    guard let ancestor, ancestor > 1 else { return false }
    var p = pid
    for _ in 0..<32 {
      if p == ancestor { return true }
      guard p > 1, let next = ProcessInspect.basic(p)?.ppid, next != p else { return false }
      p = next
    }
    return false
  }
}
