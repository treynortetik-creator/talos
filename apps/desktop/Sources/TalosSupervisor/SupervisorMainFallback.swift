import Foundation
import TalosDesktopCore

/// Two guards on Main's runtime switch (#1814): the check before the pane is stopped for the SDK, and the way back to the pane when the SDK
/// gives up. Queue-confined, like the rest of the supervisor.
extension Supervisor {
  /// Kept while Main is on its pane because the SDK gave up and the config still says sdk. The bridge never reads it.
  var fellBackPath: String { talosAppHome + "/run/talos-main-sdk-fellback" }

  func setFellBack(_ on: Bool) {
    mainRuntime.fellBack = on
    mainRuntime.fellBackStamp = on ? mainRuntime.settingStamp : nil
    if !on { mainRuntime.fellBackTell = nil }
    if on { try? AtomicFile.write(Data((mainRuntime.settingStamp ?? "1").utf8), to: fellBackPath, mode: 0o600) } else { try? FileManager.default.removeItem(atPath: fellBackPath) }
  }

  /// The updater's word on whether the health gate still decides (a pending update for this version, no health file yet). Safe from any thread.
  public func setUpdateGate(_ open: @escaping @Sendable () -> Bool) {
    q.async { [self] in mainRuntime.updateGateOpen = open }
  }

  /// #1806: the helper check made at the start of every switch to the SDK (`SdkSwitchPrep`). Safe from any thread.
  public func setSdkSwitchPrep(_ check: @escaping @Sendable () -> SdkSwitchPrep) {
    q.async { [self] in mainRuntime.prepareSdkSwitch = check }
  }

  /// How a Stop reaches the background helper (`MainRuntimeState.tellHelperStop`). Safe from any thread.
  public func setHelperStop(_ tell: @escaping @Sendable (_ quit: Bool) -> Bool) {
    q.async { [self] in mainRuntime.tellHelperStop = tell }
  }

  /// The owner (or the app for the owner) asks for an SDK start now: a give-up stamped before this belongs to an earlier start. Safe from any thread.
  /// `startId`: the start attempt on file, read by the CALLER before it sends the start (`SdkMainStop.anyStartId(of:)`): read later on the queue it
  /// could already be the new attempt's, and the ask would ignore that attempt's own give-up. The time is the caller's too.
  public func noteSdkStartAsked(startId: String?) {
    let at = options.wallClock()
    q.async { [self] in markSdkAsked(startId: startId, atMs: at) }
  }

  /// The ask is a time AND the start attempt on file then: the helper restamps `supervisor.updated` at every republish (a signed-out SDK does
  /// it every 5 s), so an old give-up republished later looks newer than the ask; its `startId` does not change.
  private func markSdkAsked(startId: String?, atMs: Double) {
    mainRuntime.sdkAskedAtMs = atMs
    mainRuntime.sdkAskedStartId = startId
  }

  /// A switch has settled on the SDK. A helper that is stopped (an earlier give-up on file) never starts Main by itself, so the app asks it to,
  /// after the pane is gone (never two Mains), and older give-ups stop counting.
  func askForSdkStart() {
    markSdkAsked(startId: SdkMainStop.anyStartId(of: probe.readFile(talosAppHome + "/" + SdkMainStop.statusFile)), atMs: options.wallClock())  // on the queue, before the helper is asked
    // not only `stopped`: after a give-up the helper is on the app's pane side (idle), and a false `blocked` stands until it is asked as well
    guard SdkMainStop.helperNotRunning(probe.readFile(talosAppHome + "/" + SdkMainStop.statusFile)) else { return }
    audit("main_sdk_start_asked", [:])
    emit(.sdkStartWanted)
  }

  /// True when the switch to the SDK must not stop the pane now (`SdkMainSwitchCheck`): the pane's own environment is not known, or the folder the
  /// SDK child would get (login-env.json as it is, and as the next publish will write it) is not the pane's, or is not there. The pane keeps
  /// running and any hold is let go; the owner is told once for each distinct reason, and the check is made again at every look.
  func sdkSwitchRefused() -> Bool {
    let why: String?
    if let paneEnv = mainRuntime.paneEnv {
      let paneDir = paneEnv["CLAUDE_CONFIG_DIR"].flatMap { $0.isEmpty ? nil : $0 }
      let agent = config.expandedAgentDir(home: options.home)
      let exists: (String) -> Bool = { folder in
        var isDir: ObjCBool = false
        let path = folder.hasPrefix("/") ? folder : agent + "/" + folder  // a relative folder is looked for where the pane and the child both run
        return FileManager.default.fileExists(atPath: path, isDirectory: &isDir) && isDir.boolValue
      }
      let onFile = SdkMainSwitchCheck.sdkFolder(loginEnv: probe.readFile(SdkHostFacts.loginEnvPath(talosHome: talosAppHome)))
      let next = launchEnv()["CLAUDE_CONFIG_DIR"].flatMap { $0.isEmpty ? nil : $0 }
      why = SdkMainSwitchCheck.refusal(pane: paneDir, sdk: onFile, exists: exists) ?? SdkMainSwitchCheck.refusal(pane: paneDir, sdk: next, exists: exists)
    } else {
      why = SdkMainSwitchCheck.unknownPaneLine
    }
    guard let why else {
      mainRuntime.switchRefusal = nil
      return false
    }
    releaseSwitchHold()
    if mainRuntime.switchRefusal != why {
      mainRuntime.switchRefusal = why
      audit("main_sdk_switch_refused", [:])  // the line names folders, so the audit says only that it happened
      _ = postToPhone { _ in why }
    }
    return true
  }

  static let prepRetryBusy = 5.0, prepRetryRefused = 30.0, prepBusyTellAfter = 60.0

  func resetSdkPrep() {
    mainRuntime.prep = .idle
    mainRuntime.prepAt = -.infinity
    mainRuntime.busySince = nil
    mainRuntime.prepBusyTold = false
    mainRuntime.prepRefusedTold = false
    mainRuntime.stopTold = .idle
    mainRuntime.stopToldAt = -.infinity
  }

  /// True when Main may settle on the SDK without being started there by it: nobody stopped it, or the helper has the Stop. Until it has, Main
  /// stays stopped on the pane's side, which keeps the helper off it (`run/main-app-pane`), and the helper is asked again.
  func helperHoldsStop(_ now: Double) -> Bool {
    guard ownerStopped || (phase == .idle && mainRuntime.notStarted), let tell = mainRuntime.tellHelperStop, mainRuntime.stopTold != .ready,
      !SdkMainStop.ownerStopMarker(probe.readFile(talosAppHome + "/" + SdkMainStop.stopMarkerFile))
    else { return true }
    guard mainRuntime.stopTold == .idle, now < mainRuntime.stopToldAt || now - mainRuntime.stopToldAt >= Self.prepRetryRefused else { return false }
    mainRuntime.stopToldAt = now
    mainRuntime.stopTold = .asking
    let quit = !ownerStopped || mainRuntime.stopToQuit
    options.background { [weak self] in
      let taken = tell(quit)
      self?.q.sync {
        guard let me = self, me.mainRuntime.stopTold == .asking else { return }  // the wish changed meanwhile
        me.audit("main_sdk_stop_told", ["taken": taken ? "yes" : "no"])
        me.mainRuntime.stopTold = taken ? .ready : .idle
      }
    }
    return false
  }

  /// #1806: true when the background helper is known to run the app's code, so the switch may begin. The check runs at the start of the switch
  /// (a helper that is told "runtime is sdk" while the pane is idle starts SDK Main by itself, on whatever code it holds, so no start request
  /// from the app can be relied on), on a thread of its own, and again at each look until it passes. Busy SDK work holds it (the owner is told
  /// once after a minute, and it goes on when quiet: the smaller choice, with no way to cut a turn); a helper that cannot be restarted keeps the pane.
  func sdkSwitchPrepared(_ now: Double) -> Bool {
    guard let ask = mainRuntime.prepareSdkSwitch else { return true }
    switch mainRuntime.prep {
    case .ready: return true
    case .asking: return false
    case .idle:
      let every = mainRuntime.busySince == nil ? Self.prepRetryRefused : Self.prepRetryBusy
      guard now < mainRuntime.prepAt || now - mainRuntime.prepAt >= every else { return false }
      mainRuntime.prepAt = now
      mainRuntime.prep = .asking
      options.background { [weak self] in
        let answer = ask()
        self?.q.sync { self?.sdkPrepAnswered(answer) }
      }
      return false
    }
  }

  private func sdkPrepAnswered(_ answer: SdkSwitchPrep) {
    guard mainRuntime.desired == .sdk, mainRuntime.active == .cli else { mainRuntime.prep = .idle; return }  // the wish changed meanwhile
    let now = clock.now()
    switch answer {
    case .ready:
      mainRuntime.prep = .ready
    case .busy:
      mainRuntime.prep = .idle
      let since = mainRuntime.busySince ?? now
      mainRuntime.busySince = since
      if !mainRuntime.prepBusyTold, now - since >= Self.prepBusyTellAfter {
        mainRuntime.prepBusyTold = true
        audit("main_sdk_helper_busy", [:])
        _ = postToPhone { _ in SdkMainSwitchCheck.helperBusyLine }
      }
    case .refused:
      mainRuntime.prep = .idle
      mainRuntime.busySince = nil
      if !mainRuntime.prepRefusedTold {
        mainRuntime.prepRefusedTold = true
        audit("main_sdk_helper_refused", [:])
        _ = postToPhone { _ in SdkMainSwitchCheck.helperRefusedLine }
      }
    }
  }

  /// The fall-back line, once the pane it speaks of is running (a start that never gets there says nothing false). Called by every tick.
  func fellBackTellTick() {
    guard let line = mainRuntime.fellBackTell, phase == .running else { return }
    mainRuntime.fellBackTell = nil
    guard recovery.saidStopped else { _ = postToPhone { _ in line }; return }
    recovery.saidStopped = false
    postAsTalos(CrashPost.runsAgain + " " + line)
  }

  /// With Main settled on the SDK, no pane and no SDK child, a stop the helper wrote (`SdkMainSwitchCheck.giveUpReasons` in supervisor-status.json:
  /// the SDK gave up) sends Main back to its pane with the same session. Only a stop stamped after the app's last SDK start counts (all of them
  /// after a relaunch). Never while a pending update for this very version still waits for its health proof: the gate judges that release, and a
  /// give-up of the old helper's child (or of a release that cannot run the SDK) must not be answered by a pane that would pass the proof (R1-2).
  /// The config still says sdk, so the choice is kept at cli, on disk too, until the config itself changes (`readMainRuntime`).
  func sdkGaveUpTick() {
    guard !mainRuntime.sdkRecovery, mainRuntime.active == .sdk, mainRuntime.desired == .sdk, !mainRuntime.switching, !isLive, !mainRuntime.fellBack, !sdkMainRunning(), !mainRuntime.updateGateOpen(),
      !SdkMainStop.loginPending(probe.readFile(talosAppHome + "/" + SdkMainStop.statusFile)),  // a signed-out start waits for the sign-in, on the SDK (the helper keeps its bridge)
      !SdkMainStop.accountUnread(probe.readFile(talosAppHome + "/" + SdkMainStop.statusFile)),  // one that could not read the account is tried again, on the SDK
      let stop = SdkMainStop.read(
        probe.readFile(talosAppHome + "/" + SdkMainStop.statusFile), notBefore: mainRuntime.sdkAskedAtMs.map { Date(timeIntervalSince1970: $0 / 1000) },
        reasons: SdkMainSwitchCheck.giveUpReasons, ignoringStartId: mainRuntime.sdkAskedStartId),
      !MainAppPane.sdkRecovery(probe.readFile(options.configPath))  // switch may have changed since the last periodic read
    else { return }
    setFellBack(true)
    mainRuntime.desired = .cli
    audit("main_sdk_gave_up", ["reason": stop.reason])
    mainRuntime.fellBackTell = SdkMainSwitchCheck.fellBackLine(reason: stop.reason, note: stop.note)
    // At once, and not with the line above: the pane can stand at a question of Claude Code for as long as nobody is at the Mac.
    if stop.reason != "start_failed", stop.startId == nil || stop.startId != mainRuntime.stopAtOpening {
      postStopLine(asTalos: true) { _ in CrashPost.stoppedInARow }
    }
  }
}
