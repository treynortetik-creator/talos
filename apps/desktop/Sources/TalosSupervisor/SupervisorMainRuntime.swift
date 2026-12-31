import Foundation
import TalosDesktopCore

/// Main's runtime as the supervisor keeps it (SupervisorMainRuntime.swift). Queue-confined, like the rest of the supervisor.
struct MainRuntimeState {
  /// What Main runs as right now: a pane (`cli`), or the bridge's SDK host (`sdk`, nothing of ours runs).
  var active: MainRuntime = .cli
  /// What the config names now (desktop.json, read again every `Supervisor.mainRuntimeReadEvery` seconds and at every start).
  var desired: MainRuntime = .cli
  var sdkRecovery = false
  /// The warning for a mistyped `main` or `main.runtime` (it names the field, not the value), so it is audited once per change.
  var skippedWarning: String?
  /// A start or an attach has asked for the runtime: before that the tick decides nothing.
  var decided = false
  var lastReadAt: Double = -.infinity
  /// The stop (cli to sdk) or the start (sdk to cli) of a switch is under way.
  var switching = false
  /// `run/main-sdk-switch` is ours and written.
  var held = false
  /// When `run/main-sdk-switch` was last written (the supervisor's clock): the bridge honours it only while the file is under 120 s old.
  var heldAt: Double = -.infinity
  /// When (wall clock, epoch ms) this hold was FIRST written. Every rewrite carries it, so the bridge's 15-minute cap runs from the start of
  /// the switch's wait, not from the latest refresh. Cleared at the release: the next switch is a new hold with a new time.
  var heldFirstMs: Double?
  /// `run/main-app-pane` as last written: the runtime and pane pid it said, and when (the supervisor's clock).
  var paneFile: (active: MainRuntime, pid: Int32)?
  var paneFileAt: Double = -.infinity
  var fleetRefusalTold = false
  /// The wait for Main to be idle (cli to sdk): the agent-list looks that count began after `since`.
  var since: Double?
  var quietLooks = 0
  /// A start wanted a pane but the SDK host's Main still runs: the tick asks again and starts it once the live file says it is gone.
  var waitsOnSdk = false
  /// `MainSdkLive`: when (the supervisor's clock) the live file was first seen stale with a live pid, and whether a future stamp was audited.
  var sdkStaleSince: Double?
  /// The live file's `at` that `sdkStaleSince` was counted for (MainSdkLive.Look.staleAt).
  var sdkStaleAt: Double?
  var futureTold = false
  var lastLook: Double = -.infinity
  /// Main runs on the SDK and the live file says its child is up (published as `Status.sdkMainUp`).
  var sdkUp = false
  var sdkBusy = false
  var sdkBackgroundStartedAt: Date?
  /// SDK Main's bridge off the relay (`SupervisorSdkRelay.swift`): the wait, and whether this outage was told.
  var relayWatch = MainWatch()
  var relayTold = false
  /// When (the supervisor's clock) `heldByLiveServer` last looked for a tmux server of ours.
  var heldLookAt: Double = -.infinity
  /// Since when those looks have got no answer (nil: the last one did).
  var heldUnansweredSince: Double?
  /// The reason the last switch to the SDK was refused before its pane stopped (told once per reason; `SupervisorMainFallback.swift`).
  var switchRefusal: String?
  /// #1806: where the helper check before a switch stands (`idle`: not asked or asked and not ready; `asking`: on its thread; `ready`), when it was
  /// last asked, since when it has answered busy, and which of its two lines were said (each once per switch wish).
  enum Prep { case idle, asking, ready }
  /// Asked (on a thread of its own) at the start of every switch from the pane to the SDK, before the pane is held or stopped: the background
  /// helper that will host SDK Main is made current first. nil: nothing to check (a supervisor with no helper). Set by the app's wiring (`setSdkSwitchPrep`).
  var prepareSdkSwitch: (@Sendable () -> SdkSwitchPrep)?
  var prep = Prep.idle
  var prepAt: Double = -.infinity
  var busySince: Double?
  var prepBusyTold = false
  var prepRefusedTold = false
  /// The person's Stop goes along to the SDK side: the helper is told BEFORE Main settles there, as from then on it starts Main by itself. Asked on
  /// a thread of its own; `quit`: the next open may lift it (`QuitStopMemory`). False: not taken, asked again. nil: a supervisor with no helper.
  var tellHelperStop: (@Sendable (_ quit: Bool) -> Bool)?
  var stopTold = Prep.idle
  var stopToldAt: Double = -.infinity
  /// Talos opened without starting its pane, and nobody has started it since: a change of runtime is no start either.
  var notStarted = false
  /// The Stop that stands is the one of "Quit and stop": it is handed on as that.
  var stopToQuit = false
  /// When (wall clock, epoch ms) the app last asked for an SDK start (a switch settled, or the owner pressed Start): a give-up stamped before
  /// it is an earlier start's. nil until then: after a relaunch every give-up on file belongs to the helper's life that is still running.
  var sdkAskedAtMs: Double?
  /// The start attempt (`startId`) on file when it was asked: a give-up of that attempt stays old however often the helper republishes it.
  var sdkAskedStartId: String?
  /// The SDK gave up and Main went back to its pane: the config still says sdk, so `desired` stays cli until the config changes. Kept in
  /// `run/talos-main-sdk-fellback` so a relaunch, a crash or a rescue keeps it; `fellBackLoaded`: that file has been read this run.
  var fellBack = false
  var fellBackLoaded = false
  /// The runtime settings' stamp (`MainRuntimeChoice.stamp`) at the last read, and the one the fall-back mark was written under (nil: a mark of an older app, which says none).
  var settingStamp: String?
  var fellBackStamp: String?
  /// The line for a fall-back that has been decided and not yet said: it is posted once the pane runs, never before (R1-2).
  var fellBackTell: String?
  /// The start attempt of a give-up that was already on file when this app opened: the helper told the owner of it.
  var stopAtOpening: String?
  /// Asks the updater whether a pending update for this very version is still waiting for its health proof (set once by the app's wiring; `setUpdateGate`).
  var updateGateOpen: @Sendable () -> Bool = { false }
  /// The environment the running pane was started with by this app (nil: no pane of ours, or one adopted from an earlier run, whose
  /// environment is not known). A switch to the SDK compares its `CLAUDE_CONFIG_DIR`.
  var paneEnv: [String: String]?
}

extension Supervisor {
  /// How often the tick reads desktop.json again for a change of runtime (seconds on the supervisor's clock).
  static let mainRuntimeReadEvery: Double = 5
  /// The bridge holds Main's inbound while this file exists (`MAIN_SWITCH_FILE`, apps/bridge/src/main-wake.ts), so no message lands in a pane
  /// that is about to stop. Its content is the bare word `queue` (a bridge that only knows the word still sees the hold); the hold's first time is beside it.
  static let switchFile = "run/main-sdk-switch"
  /// How often the hold is written again while Main waits for its idle (seconds): the bridge lets the file lapse at 120 s (`MAIN_SWITCH_STALE_MS`).
  static let switchHoldRewriteEvery: Double = 30
  /// How long the look for an older tmux server may go unanswered before the start is said to have failed (seconds).
  static let heldUnansweredFor: Double = 60

  /// The epoch ms of the hold's first write, in a file of its own so `run/main-sdk-switch` stays the bare word. Written with every refresh (so its
  /// time stays fresh) and removed with the hold. The bridge measures its 15-minute cap from it (`MAIN_SWITCH_FIRST_FILE`).
  static let switchFirstFile = "run/main-sdk-switch-first"
  /// A first-time file older than this (seconds) is a leftover of an earlier hold, not one to carry on (the bridge's `MAIN_SWITCH_MAX_AGE_MS`).
  static let switchFirstAdoptWithin: Double = 120

  var switchFilePath: String { talosAppHome + "/" + Self.switchFile }
  var switchFirstPath: String { talosAppHome + "/" + Self.switchFirstFile }

  /// The first time of a hold an earlier run of the app left (a restart or an update mid-wait): only a fresh file whose time is not ahead of now,
  /// so the 15-minute clock goes on instead of starting again.
  private func adoptableFirstMs() -> Double? {
    guard let data = probe.readFile(switchFirstPath), let text = String(data: data, encoding: .utf8), let ms = Double(text.trimmingCharacters(in: .whitespacesAndNewlines)),
      let st = try? FileManager.default.attributesOfItem(atPath: switchFirstPath), let at = st[.modificationDate] as? Date
    else { return nil }
    let wall = options.wallClock()
    guard ms <= wall, abs(wall / 1000 - at.timeIntervalSince1970) <= Self.switchFirstAdoptWithin else { return nil }
    return ms
  }

  // MARK: reading

  /// Reads the two files again. A mistyped runtime is skipped with a warning (field only), and the default decides.
  func readMainRuntime() {
    guard options.readsMainRuntime else { return }
    mainRuntime.lastReadAt = clock.now()
    let desktop = probe.readFile(options.configPath)
    let recovery = MainAppPane.sdkRecovery(desktop)
    if recovery != mainRuntime.sdkRecovery {
      mainRuntime.sdkRecovery = recovery
      mainRuntime.paneFile = nil  // publish the changed fallback promise this tick
    }
    let outcome = MainRuntimeChoice.read(desktop: desktop, bridgeConfig: probe.readFile(talosAppHome + "/config.json"))
    let warning = MainRuntimeChoice.warning(desktop: desktop)
    if warning != mainRuntime.skippedWarning, let warning { audit("main_runtime_skipped", ["field": warning.contains("\"main.runtime\"") ? MainRuntimeChoice.field : "main"]) }
    mainRuntime.skippedWarning = warning
    guard case .runtime(let r, let refused) = outcome else { return }
    var next = r
    let stamp = MainRuntimeChoice.stamp(desktop: desktop, bridgeConfig: probe.readFile(talosAppHome + "/config.json"))
    mainRuntime.settingStamp = stamp
    if !mainRuntime.fellBackLoaded {
      mainRuntime.fellBackLoaded = true
      mainRuntime.stopAtOpening = SdkMainStop.read(probe.readFile(talosAppHome + "/" + SdkMainStop.statusFile), reasons: SdkMainSwitchCheck.giveUpReasons)?.startId
      let mark = probe.readFile(fellBackPath)
      mainRuntime.fellBack = mark != nil
      mainRuntime.fellBackStamp = mark.flatMap { String(data: $0, encoding: .utf8) }.flatMap { $0 == "1" || $0.isEmpty ? nil : $0 }
    }
    if mainRuntime.fellBack {
      // the SDK gave up: cli until the config itself says otherwise (cli, or a setting that is not the one it gave up under)
      if recovery || next == .cli || mainRuntime.fellBackStamp.map({ $0 != stamp }) == true { setFellBack(false) } else { next = .cli }
    }
    if next != mainRuntime.desired { audit("main_runtime_read", ["runtime": next.rawValue]) }
    mainRuntime.desired = next
    if refused, !mainRuntime.fleetRefusalTold { audit("main_sdk_fleet_lead_refused", [:]) }
    mainRuntime.fleetRefusalTold = refused
  }

  // MARK: starts

  /// A relaunch reads Main's runtime BEFORE it asks tmux (#1386): with Main on the SDK and no tmux server of ours running there is nothing to
  /// attach to, and asking would run tmux on every launch (a tmux that crashes, like the bundled 3.8, then left "can't reach its background
  /// window"). True when it settled on the SDK. A server that runs keeps today's attach, so two Mains never share one conversation.
  func settledOnSdkBeforeAttach() -> Bool {
    let serverRuns = options.ownTmuxSocket.map { options.serverCheck($0) ?? true } ?? host.tmuxServerRuns
    guard options.readsMainRuntime, !configUnreadable, !serverRuns else { return false }
    readMainRuntime()
    return mainRuntime.desired == .sdk && mainRuntimeBlocksPane()
  }

  /// Asked by every way a pane is launched (the cold start, the restart after a crash, Restart, a new conversation): true when the
  /// runtime says there is no pane to start, and the start is over. It reads the file now, so a start never acts on a stale answer.
  func mainRuntimeBlocksPane() -> Bool {
    guard options.readsMainRuntime else { return false }
    mainRuntime.decided = true
    readMainRuntime()
    guard mainRuntime.desired == .sdk else {
      // a pane beside a live SDK Main would be two Mains on one conversation: wait, say why, and let the tick start it
      guard sdkMainRunning() else { mainRuntime.waitsOnSdk = false; return false }
      waitOnSdkHost()
      return true
    }
    mainRuntime.heldLookAt = -.infinity  // a start looks again, whatever the tick saw a moment ago
    mainRuntime.waitsOnSdk = false
    settleOnSdk()
    return true
  }

  /// Whether the SDK host's Main still runs: the test hook if there is one, else the live file under this supervisor's talos home (the home the
  /// pane file and the hold use), read on the supervisor's clocks.
  func sdkMainRunning() -> Bool { sdkLook().running }

  /// The same look with the host's word on whether its child passed init and the account check (`MainSdkLive.Look.up`). The test hook has no
  /// file, so its answer stands for both.
  func sdkLook() -> MainSdkLive.Look {
    guard options.readsSdkLive else { return MainSdkLive.Look(running: false, staleSince: nil, staleAt: nil, future: false) }
    let l = MainSdkLive.look(
      probe.readFile(talosAppHome + "/" + MainSdkLive.file), nowMs: options.wallClock(), staleSince: mainRuntime.sdkStaleSince,
      staleAt: mainRuntime.sdkStaleAt, monoNow: clock.now())
    mainRuntime.sdkStaleSince = l.staleSince
    mainRuntime.sdkStaleAt = l.staleAt
    if l.future, !mainRuntime.futureTold { audit("main_sdk_live_future", [:]) }
    mainRuntime.futureTold = l.future
    return l
  }

  /// No pane is started; nothing runs of ours, so the phase is idle with the reason in the status.
  private func waitOnSdkHost() {
    if !mainRuntime.waitsOnSdk { audit("main_pane_waits_on_sdk", [:]) }
    mainRuntime.waitsOnSdk = true
    restartAt = nil
    if phase != .idle { phase = .idle }
    publish()
  }

  /// The one place Main settles on the SDK, so every way there (a relaunch's attach, a cold start, a restart, the tick's switch) passes it. A host
  /// that is not tmux answers "nothing runs" without asking anything, which is no proof when a tmux server of ours is alive: a pane Main from
  /// before may still run on it, and an SDK Main beside it would be two Mains on one conversation. Then Main is held, plainly, with no SDK
  /// pane file, and the look is repeated (every 10 s from the tick, at once from a start) until the server is gone. A look with no answer holds
  /// Main just the same, but is said to be a failed start only after `heldUnansweredFor` (#2393: right after a restart `ps` can be slow).
  private func heldByLiveServer() -> Bool {
    guard host.kind != .tmux, let socket = options.ownTmuxSocket else { return false }
    let now = clock.now()
    let held = phase == .stopped(.startFailed(MainRuntimeChoice.earlierAgentLine))
    let unanswered = mainRuntime.heldUnansweredSince
    if held || unanswered != nil, now >= mainRuntime.heldLookAt, now - mainRuntime.heldLookAt < 10 { return true }
    mainRuntime.heldLookAt = now
    let runs = options.serverCheck(socket)
    mainRuntime.heldUnansweredSince = runs == nil ? unanswered ?? now : nil
    guard runs != false else { return false }
    // a switch whose pane was just stopped is not looked at again by the tick, so it is said at once
    if runs == nil, !held, !mainRuntime.switching, now - (unanswered ?? now) < Self.heldUnansweredFor {
      if unanswered == nil { audit("sdk_held_no_answer", [:]) }
      return true
    }
    if !held {
      audit("sdk_held_server_alive", [:])
      fail(.startFailed(MainRuntimeChoice.earlierAgentLine))
    }
    return true
  }

  /// Main runs on the SDK through the bridge: no pane, nothing launched, nothing adopted; the status says so.
  func settleOnSdk() {
    if heldByLiveServer() { return }
    let wasSwitching = mainRuntime.switching
    mainRuntime.active = .sdk
    mainRuntime.paneEnv = nil
    if wasSwitching { askForSdkStart() }
    mainRuntime.switching = false
    mainRuntime.since = nil
    mainRuntime.quietLooks = 0
    mainRuntime.notStarted = false
    resetSdkPrep()  // the next switch checks the helper again
    // The agent lock stays held on purpose: other checks read it as "the app owns Main", and on the SDK the app still does (the bridge hosts
    // the conversation, but the app decides its runtime). Releasing it here would tell them nobody does.
    releaseSwitchHold()
    needsYou = nil
    restartAt = nil
    if phase != .idle { phase = .idle }
    // no pane will ever publish the SDK host's facts: do it here, with the environment and folder a pane start would use (SdkHostFactsTick.swift)
    publishSdkHostFacts(env: launchEnv(), cwd: config.expandedAgentDir(home: options.home))
    writeAppPane(clock.now(), force: true)
    audit("main_runtime_sdk", ["switch": wasSwitching ? "yes" : "no"])
    publish()
  }

  // MARK: the switch file

  /// Writes the hold, and again every `switchHoldRewriteEvery` seconds while it is wanted, so a long turn does not let the bridge's 120 s lapse
  /// release Main's inbound into a pane that is about to stop.
  func holdMainInbound(_ now: Double) {
    guard !mainRuntime.held || now < mainRuntime.heldAt || now - mainRuntime.heldAt >= Self.switchHoldRewriteEvery else { return }
    do {
      let firstMs = mainRuntime.heldFirstMs ?? adoptableFirstMs() ?? options.wallClock()
      try AtomicFile.write(Data("\(Int64(firstMs))".utf8), to: switchFirstPath, mode: 0o600)  // first: a reader that sees the hold finds its time
      try AtomicFile.write(Data("queue".utf8), to: switchFilePath, mode: 0o600)
      mainRuntime.held = true
      mainRuntime.heldAt = now
      mainRuntime.heldFirstMs = firstMs
    } catch { audit("main_switch_hold_failed", [:]) }
  }

  func releaseSwitchHold() {
    guard mainRuntime.held else { return }
    try? FileManager.default.removeItem(atPath: switchFilePath)
    try? FileManager.default.removeItem(atPath: switchFirstPath)
    mainRuntime.held = false
    mainRuntime.heldFirstMs = nil
  }

  // MARK: the pane file

  var appPanePath: String { talosAppHome + "/" + MainAppPane.file }

  /// Tells the bridge what Main runs as and whether a pane child is live (`MainAppPane`). Written at every decision (`force`), whenever what it says
  /// changes (the tick sees a pane start or stop), and at least every `MainAppPane.everySeconds`, so the bridge never reads it as old.
  func writeAppPane(_ now: Double, force: Bool = false) {
    guard options.readsMainRuntime, mainRuntime.decided else { return }
    let pid: Int32 = isLive ? (launch?.childPid ?? 0) : 0
    let same = mainRuntime.paneFile.map { $0.active == mainRuntime.active && $0.pid == pid } ?? false
    guard force || !same || now < mainRuntime.paneFileAt || now - mainRuntime.paneFileAt >= MainAppPane.everySeconds else { return }
    do {
      let data = MainAppPane.encode(active: mainRuntime.active, panePid: pid, atMs: options.wallClock(), fallback: !mainRuntime.sdkRecovery)
      try AtomicFile.write(data, to: appPanePath, mode: 0o600)
      mainRuntime.paneFile = (mainRuntime.active, pid)
      mainRuntime.paneFileAt = now
    } catch { audit("main_app_pane_failed", [:]) }
  }

  // MARK: the tick

  /// One look at the runtime. A change applies only at Main's idle (the permission change's rule: no turn, no draft, no question, no
  /// background work, a few quiet looks in a row), through the quiet stop that `restart_main` uses, or a start that resumes the id.
  func mainRuntimeTick(_ now: Double) {
    guard options.readsMainRuntime, mainRuntime.decided else { return }
    // a supervisor that let go of Main, or cannot read its config, knows nothing about the host: it must not keep saying "up"
    guard !detached, !configUnreadable else { setSdkUp(false); return }
    defer { writeAppPane(now) }
    defer { sdkUpLook() }
    // a pane that is live means Main runs as one, whatever was settled before (an adopted pane)
    if isLive, mainRuntime.active == .sdk, !mainRuntime.switching { mainRuntime.active = .cli }
    if now - mainRuntime.lastReadAt >= Self.mainRuntimeReadEvery { readMainRuntime() }
    // a start that waited on the SDK host's Main goes on once it is gone (a runtime that turned sdk meanwhile ends the wait: the tick settles it; on the sdk side the switch back asks for itself)
    if mainRuntime.waitsOnSdk, !isLive, !detached {
      // a Stop pressed during the wait ends it; on the sdk side the wait stays on file, so the switch back knows that somebody pressed Start
      if mainRuntime.desired == .sdk || ownerStopped { mainRuntime.waitsOnSdk = false } else if mainRuntime.active == .cli, !sdkMainRunning() { startColdLocked(); return }
    }
    sdkGaveUpTick()
    fellBackTellTick()
    if mainRuntime.desired != .sdk { mainRuntime.switchRefusal = nil; resetSdkPrep() }  // a second wish for the SDK is told again
    // the file is held only for a stop that is in flight, or while Main is waiting to be idle for it
    let waiting = mainRuntime.active == .cli && mainRuntime.desired == .sdk && phase == .running
    if !waiting, !mainRuntime.switching {
      mainRuntime.since = nil
      releaseSwitchHold()
    }
    guard !mainRuntime.switching, mainRuntime.desired != mainRuntime.active else {
      if mainRuntime.desired == mainRuntime.active {
        mainRuntime.since = nil
        mainRuntime.quietLooks = 0
        // a Stop during a move that was then taken back: on the SDK the helper keeps the Stop, and here nothing is stopped or started
        if mainRuntime.active == .sdk, phase == .stopped(.user) { phase = .idle; publish() }
      }
      return
    }
    switch mainRuntime.desired {
    case .sdk:
      guard sdkSwitchPrepared(now) else { return }  // first, before the pane is held or stopped: the helper that will host Main is current
      cliToSdk(now)
    case .cli: sdkToCli()
    }
  }

  /// Main is up on the SDK when it runs there and the SDK host's live file says its child passed init and the account check (`MainSdkLive.Look.up`). Looked at every tick, and only
  /// then: a pane runtime never reads the file for this. A change is published at once, so setup and the hello see it without a start.
  private func sdkUpLook() {
    guard mainRuntime.active == .sdk, !mainRuntime.switching else { setSdkUp(false); return }
    let look = sdkLook()
    setSdkUp(look.up, busy: look.busy, backgroundStartedAt: look.backgroundStartedAt)
  }

  private func setSdkUp(_ up: Bool, busy: Bool = false, backgroundStartedAt: Date? = nil) {
    guard up != mainRuntime.sdkUp || busy != mainRuntime.sdkBusy || backgroundStartedAt != mainRuntime.sdkBackgroundStartedAt else { return }
    mainRuntime.sdkBackgroundStartedAt = backgroundStartedAt
    mainRuntime.sdkUp = up
    mainRuntime.sdkBusy = busy
    publish()
  }

  private func cliToSdk(_ now: Double) {
    switch phase {
    case .idle, .blocked, .stopped:
      guard helperHoldsStop(now) else { return }
      settleOnSdk()  // no pane is running (never started, stopped, failed): nothing to wait for
    case .starting, .cleaningUp, .waitingToRestart, .stopping:
      // A start that has stalled (`startStalled`) never reaches `.running`, so waiting for it would leave the pane alive for as long as the app runs
      // and the bridge would never see it gone (#1441). It has no turn to cut: it is stopped the same way, and the SDK is told only after that.
      guard phase == .starting, needsYou == .startStalled, holdsSessionLock, !ownerStopped, !sdkSwitchRefused() else { break }
      switchPaneToSdk()
    case .running:
      guard !sdkSwitchRefused() else { return }  // before the hold and the stop: a refused switch leaves the pane as it is
      holdMainInbound(now)
      guard holdsSessionLock, !ownerStopped else { return }
      if mainRuntime.since == nil { mainRuntime.since = now }
      guard mainIsQuiet() else { return }
      switchPaneToSdk()
    }
  }

  /// The quiet stop of the app's pane, then `settleOnSdk` (which tells the bridge no pane runs): never two Mains, the SDK starts after the pane is gone.
  private func switchPaneToSdk() {
    mainRuntime.switching = true
    audit("main_runtime_switch", ["to": "sdk"])
    afterStop = { [weak self] in
      guard let me = self else { return }
      me.settleOnSdk()
    }
    beginStop(reason: .user, closeHost: true)
    if phase == .running || phase == .starting {  // the stop did not begin (it waits on something else): not a switch in flight
      mainRuntime.switching = false
      afterStop = nil
    }
  }

  /// The pane is for Main again: the same session id, so `--resume` (`launchLocked` reads `session.id`). The SDK host is idle when nothing
  /// of ours says otherwise.
  private func sdkToCli() {
    guard !sdkMainRunning() else { return }
    // the owner's Stop goes along: the one pressed here, or the helper's marker unless Start was pressed since
    let stays = ownerStopped || (!mainRuntime.waitsOnSdk && SdkMainStop.ownerStopMarker(probe.readFile(talosAppHome + "/" + SdkMainStop.stopMarkerFile)))
    mainRuntime.switching = true
    audit("main_runtime_switch", ["to": "cli"])
    mainRuntime.active = .cli
    writeAppPane(clock.now(), force: true)  // before the pane exists: the bridge must stop hosting Main on the SDK
    if stays {
      phase = .stopped(.user)
      publish()
    } else {
      startColdLocked()
    }
    mainRuntime.switching = false
  }

  /// The same rule as the saved permission change that waits for Main to finish (`permissionPendingTick`): `pendingQuietLooks` agent-list
  /// looks in a row, each newer than the last, that began after the wait did.
  private func mainIsQuiet() -> Bool {
    func notYet() { mainRuntime.quietLooks = 0 }
    let look = quietLookLocked()
    guard look.notQuiet.isEmpty, status.agentActivity == "idle" else { notYet(); return false }
    if let pane = look.pane, ProcTable.waitReason(panes: [pane], table: recovery.procTable()) != nil {
      notYet()
      return false
    }
    let fresh = recovery.freshPollStart
    guard let since = mainRuntime.since, fresh > since else { return false }
    if fresh != mainRuntime.lastLook {
      mainRuntime.lastLook = fresh
      mainRuntime.quietLooks += 1
    }
    return mainRuntime.quietLooks >= Self.pendingQuietLooks
  }
}
