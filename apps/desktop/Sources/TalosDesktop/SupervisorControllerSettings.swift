import Foundation
import TalosDesktopCore
import TalosSupervisor

/// Setup and settings: importing a pasted command, the setup commit, the settings edits, the switches and hotkeys, the launch line and the
/// permission mode. The state they share (`pendingEdits`, `pendingConfig`) stays in `SupervisorController.swift`.
extension SupervisorController {
  /// "Import a pasted command" (4.1). nil = saved (and `importNote` says so); a string is the reason it was not. `thenStart`:
  /// the setup is made, so start the session too, unless one is already running (it keeps the command it started with).
  func importCommand(_ text: String, thenStart: Bool = false) -> String? {
    importNote = ""
    do {
      let spec = try LaunchSpec.parse(text, home: NSHomeDirectory())
      // Settings changed before setup join the file now; the pasted line's own folder still wins over a held one.
      var c = PreSetup.base(for: settledConfig(), configured: configured, store: store)
      if let d = spec.agentDir { c.agentDir = d }
      c.claudePath = spec.program == "claude" ? "auto" : spec.program
      c.args = MainChannelFlag.ensured(spec.args)
      c.env = BridgeEnv.merged(spec.env)  // the bridge variables stay even when the pasted line has none (audit D45)
      if let id = spec.resumeId, id != c.session.id { c.session = DesktopConfig.Session(id: id, previousIds: c.session.previousIds) }
      guard commitSetup(c) else { return SetupText.importNotSaved(path: Self.configPath) }
      if sessionIsUp {
        importNote = SetupText.importSavedRunning
      } else {
        importNote = thenStart && beginSession(self) ? SetupText.importSaved : SetupText.importSavedNotStarted
      }
      return nil
    } catch let e as LaunchSpec.ParseError {
      return e.description
    } catch {
      return "\(error)"
    }
  }

  /// The setup is made: `desktop.json` is written (importing a command, Adopt and Create are the setup, so they may create it),
  /// the held pre-setup values are dropped and the supervisor and the workers go on. False when the file did not appear.
  /// This is the one place the main thread still waits for the supervisor's queue: its callers answer "was the file written" at
  /// once (Import, Adopt, Create), and they are the setup, not a settings change.
  /// What the setup builds on: the supervisor's config once its queue has run. The setup replaces the whole config, so it must
  /// start from what a tick in flight has just published (a new conversation id), not from a copy read before that tick ended.
  /// It waits, as `commitSetup` does right after.
  func settledConfig() -> DesktopConfig {
    supervisor.drain()
    pendingConfig = nil  // every edit sent so far has been applied
    return supervisor.currentConfig()
  }

  /// `newInstall: false` for Adopt: that owner already runs Main in a terminal, so setup never gives it the SDK switch.
  func commitSetup(_ c: DesktopConfig, newInstall allowed: Bool = true) -> Bool {
    // The file is there (so the check below would pass) but nothing was written: the supervisor refuses while it cannot be read.
    guard !refusedForUnreadableConfig() else { return false }
    // "New" has to hold for the home this setup chose (an Import may set TALOS_APP_HOME): a supervisor.json there is an upgrade.
    let home = Self.talosHome(cfg: c, env: launchEnv)
    // A supervisor.json counts only when this app stamped it (#1362): an old install's leftover must not keep a fresh setup off the SDK.
    let isNew = allowed && newInstall && !NewInstall.supervisorIsOurs(atPath: home + "/supervisor.json")
    supervisor.createConfig(c, newInstall: isNew, appVersion: Self.appVersion)  // a new install's file starts with sdk_default: true, before any start below
    supervisor.drain()
    pendingConfig = nil  // every edit queued before this has been applied, and `c` replaced the config
    guard FileManager.default.fileExists(atPath: Self.configPath) else { return false }
    newInstall = false  // only now: a first create that failed keeps it for the retry
    PreSetup.finish(store: store, fileExists: true)
    configured = true
    configRevision += 1
    startAutoUpdater()  // setup finished in this session: the updater's timer must not wait for a relaunch
    startSuperviseAgent()
    // setup finished: own-session threads must not wait for a relaunch (D10). Not while the manager is being replaced for a new
    // Talos home: this one is being let go, and the one that replaces it is started when the move ends.
    if !movingHome { workers?.startTicking() }
    return true
  }

  /// Create, Adopt and Choose end here: name the folder. Before setup this makes `desktop.json` with the Talos launch flags; after
  /// it only the folder changes (the launch command is the owner's, and a running session keeps its folder until it restarts).
  /// nil = saved; a string is the reason it was not.
  func useAgentFolder(_ dir: String, launchArgs: [String], restored: RestoredAgent? = nil) -> String? {
    let home = NSHomeDirectory()
    let shown = dir.hasPrefix(home + "/") ? "~" + dir.dropFirst(home.count) : dir
    guard configured else {
      var c = PreSetup.base(for: settledConfig(), configured: false, store: store)
      restored?.apply(to: &c)
      c.agentDir = shown
      c.args = launchArgs
      c.env = BridgeEnv.merged(c.env)
      return commitSetup(c) ? nil : SetupText.importNotSaved(path: Self.configPath)
    }
    guard !refusedForUnreadableConfig() else { return SupervisorNotice.configUnreadable }
    edit({ $0.agentDir = shown }, bumpRevision: true)
    return nil
  }

  /// The config as the main thread should read it: `currentConfig()` with the edits this controller has sent and the supervisor
  /// has not applied yet. Once they are all applied it is `currentConfig()` again.
  var configNow: DesktopConfig { pendingConfig ?? supervisor.currentConfig() }

  /// One settings edit, without waiting on the supervisor's queue (a tick holds it through its tmux calls and the login-shell
  /// read). The edit still runs there, on the config as it is at that moment; `configNow` shows it at once. `bumpRevision`: tell
  /// the open windows to reload, once `currentConfig()` has it. `then`: told on the main thread whether it was kept; an edit that could not be
  /// written is then taken back first, so `configNow` has the old value again.
  func edit(
    _ change: @escaping @Sendable (inout DesktopConfig) -> Void, bumpRevision: Bool = false,
    through: ((@escaping @Sendable (inout DesktopConfig) -> Void, @escaping @Sendable (Bool) -> Void) -> Void)? = nil,
    then: (@MainActor @Sendable (_ kept: Bool) -> Void)? = nil
  ) {
    var c = configNow
    change(&c)
    pendingConfig = c
    pendingEdits += 1
    let done: @Sendable (Bool) -> Void = { [weak self] kept in
      Task { @MainActor in
        guard let self else { return }
        self.pendingEdits -= 1
        let takenBack = !kept && then != nil
        if self.pendingEdits == 0 || takenBack { self.pendingConfig = nil }
        // a refused edit (the settings file cannot be read, or not written) is not in the config: the windows reload and show what is
        if bumpRevision || takenBack || self.supervisor.status.configUnreadable { self.configRevision += 1 }
        then?(kept)
      }
    }
    if let through { through(change, done) } else { supervisor.mutateConfig(change, undoIfNotSaved: then != nil, then: done) }
  }

  /// With `desktop.json` unreadable no setting is saved (the supervisor refuses, whoever asks); this puts the reason in the menu at
  /// once, for the callers that report their own result. True when that is the case.
  func refusedForUnreadableConfig() -> Bool {
    guard supervisor.status.configUnreadable else { return false }
    notice = SupervisorNotice.configUnreadable
    return true
  }

  /// Saves one Mac setting. The edit runs on the supervisor's own queue, so a change the supervisor made meanwhile (the
  /// conversation id) is kept. Before setup the file must not appear, so the values are held for Import or Adopt instead.
  /// It does not wait for the supervisor: read the result with `configNow`, not `supervisor.currentConfig()`. `then`: whether it was kept.
  func saveSetting(_ edit: @escaping @Sendable (inout DesktopConfig) -> Void, then: (@MainActor @Sendable (_ kept: Bool) -> Void)? = nil) {
    guard !refusedForUnreadableConfig() else {
      then?(false)
      return
    }
    self.edit(edit, then: then)
    if !configured { PreSetup.record(configNow, in: store) }
  }

  /// The four switches the phone and the agent may hand over (`DesktopHandoff`), set by the one code the toggles run: the Advanced and General
  /// toggles call this, and so does the applier below, so a hand-off changes the toggles and everything that follows them as a tap would.
  /// `sdk_default` is written to desktop.json as that one key (`Supervisor.setSdkDefault`), never through the config's own save, so no stale copy
  /// of it can be written back; the other three are config fields saved like any setting. Keep-awake also tells the power assertion.
  /// `then`: whether it was kept.
  func setSwitch(_ key: DesktopHandoff.Key, _ on: Bool, then: (@MainActor @Sendable (_ kept: Bool) -> Void)? = nil) {
    switch key {
    case .sdkDefault:
      // before setup there is no file and a toggle must not make it (nothing runs to be moved yet); an unreadable file is the supervisor's refusal
      guard configured, !refusedForUnreadableConfig() else {
        then?(false)
        return
      }
      supervisor.setSdkDefault(on) { [weak self] result in
        Task { @MainActor in
          self?.configRevision += 1  // the windows read the file again
          then?(result == .written)
        }
      }
    case .keepAwakeOnAC: setAwakeMode(on ? .pluggedIn : .never, then: then)
    case .autoUpdate, .unstickMain:
      saveSetting({ key.apply(on, to: &$0) }, then: then)
    }
  }

  /// "Protect Talos's own settings", from a person's press only (`MacSettingKey.needsPress`; the phone and the agent have no key for it). The
  /// check is put in place or taken away at the start of the agent, so an agent that is up restarts. A busy one is asked about first, in the box
  /// (`askRestart`); with "Not now", or where the box cannot come up just now, nothing restarts and the notice says when the change counts.
  /// Over Settings or without a server it is the alert that asks (`restartAsksByAlert`).
  func setOwnCheck(_ on: Bool, then: (@MainActor @Sendable (_ kept: Bool) -> Void)? = nil) {
    saveSetting({ $0.ownCheck = on }) { [weak self] kept in
      then?(kept)
      guard kept, let self else { return }
      self.configRevision += 1
      // after the page has its answer: the question about a busy agent waits for a person
      Task { @MainActor in
        guard self.agentIsUp else { return }
        let place = self.agentPlace
        guard place.onSdk, !place.moveWaits, MainSdkLive.busy(self.sdkLiveData), !self.restartAsksByAlert() else { return self.restart() }
        let answer: @MainActor (Bool) -> Void = { [weak self] yes in
          if yes { self?.restart(asked: true) } else { self?.notice = MacAskWords.restartLater }
        }
        if !self.askRestart(answer) { answer(false) }
      }
    }
  }

  /// The extra lock on protected files is on, or was at the last good reading.
  var extraLockOn: Bool { OsSandbox.switchState(talosHome: workersHome).isOn }

  /// Turning it on also opens Talos at login: after a restart only the open app keeps the Mac awake. `login`: false for a change no person
  /// is known to have pressed, which leaves the login item alone. `then` is about the mode; a login item that failed says so itself.
  func setAwakeMode(_ mode: DesktopConfig.AwakeMode, login: Bool = true, then: (@MainActor @Sendable (Bool) -> Void)? = nil) {
    KeepAwake.shared.setMode(mode)
    saveSetting({ $0.awakeMode = mode }) { [weak self] kept in
      if !kept, let self { KeepAwake.shared.setMode(self.configNow.awakeMode) }
      if kept, login, mode != .never { LoginItemController.shared.enableIfNeeded() }
      then?(kept)
    }
  }

  /// Applies what the bridge handed over (docs/desktop-settings-handoff.md), at launch and from the once-a-second look (`refreshNow`): the app
  /// already looks at the Talos home that often, a stat of one name costs nothing, and a file watch would have to be rebuilt every time the home
  /// moves. Not before setup and not with an unreadable desktop.json: the file waits where it is, and the first look after either ends applies it.
  func applyDesktopHandoff() {
    guard configured, !supervisor.status.configUnreadable else { return }
    let home = Self.talosHome(cfg: supervisor.currentConfig(), env: launchEnv)
    if DesktopSessionHandoff.isPending(talosHome: home) {
      supervisor.applySessionHandoff(talosHome: home) { [weak self] changed in
        if changed { Task { @MainActor in self?.configRevision += 1 } }
      }
    }
    guard DesktopHandoff.isPending(talosHome: home) else { return }
    DesktopHandoff.consume(talosHome: home) { key, on in setSwitch(key, on) }
    configRevision += 1
  }

  /// The compose hotkey, after setup (before it the hotkey lives in the app's own defaults: `HotkeyView`).
  func saveComposeHotkey(_ saved: String) { saveSetting { $0.hotkeys.compose = saved } }
  func saveCaptureHotkey(_ saved: String) { saveSetting { $0.hotkeys.capture = saved } }

  /// The launch command box (Mac settings → Session). Program and arguments only; see `LaunchEdit`.
  func editLaunchLine(_ text: String) -> LaunchEdit.Outcome {
    guard configured else { return .refused(SetupText.launchNeedsSetup) }
    guard !refusedForUnreadableConfig() else { return .refused(SupervisorNotice.configUnreadable) }
    let o = LaunchEdit.evaluate(text, against: configNow, home: NSHomeDirectory())
    if case .updated(let path, let args) = o {
      edit(
        { c in
          c.claudePath = path
          c.args = args
        }, bumpRevision: true)
    }
    return o
  }

  /// The permission mode picker (Mac settings → Session). The flag is replaced in the saved arguments; with `restart` a running agent
  /// is restarted cold in the same step (`Supervisor.changePermissionMode`). The owner has decided about a turn in progress by now
  /// (`PermissionModeSetting.followUp`). Nothing is saved or restarted for the mode already in force. On the SDK no pane
  /// runs: an agent that is up gets the mode from the helper's restart, once `desktop.json` has it (`asked`: as in `restartSdk`).
  @discardableResult
  func setPermissionMode(_ mode: PermissionMode, restart: Bool, asked: Bool = false) -> PermissionModeSetting.Outcome {
    guard configured, !refusedForUnreadableConfig() else { return .unchanged }
    let o = PermissionModeSetting.evaluate(mode, against: configNow, addsChannelsFlag: true)
    guard case .updated = o else { return o }
    let go = restart && prepareToStart()
    if go { supervisor.startTicking() }
    edit(
      { $0.args = MainChannelFlag.ensured(PermissionModeSetting.applying(mode, to: $0.args)) }, bumpRevision: true,
      through: { [supervisor] _, done in
        supervisor.changePermissionMode(mode, restart: go) {
          done(true)
          Task { @MainActor [weak self] in
            guard let self, self.mainOnSdkNow, self.savedModeIs(mode) else { return }
            self.forgetModeFromChat()
            if go, self.sdkMainRunningNow { self.restartSdk(asked: asked) }
          }
        }
      })
    return o
  }

  /// The mode a card in the chat set, which the bridge keeps through restarts when it is the stricter one: the choice made here replaces it.
  private func forgetModeFromChat() {
    try? FileManager.default.removeItem(atPath: workersHome + "/" + MainSdkLive.fromChatFile)
  }

  /// `desktop.json` itself has `mode`: a write that failed must not cost the choice made in the chat, or restart into the old mode.
  private func savedModeIs(_ mode: PermissionMode) -> Bool {
    guard let saved = try? ConfigFile.load(Self.configPath) else { return false }
    return PermissionModeSetting.read(saved.args) == .mode(mode)
  }

  /// The saved mode, for an agent that runs in another one. `chosen`: the person chose it just now, which also ends a choice made in the chat.
  func restartForMode(chosen: Bool, asked: Bool = false) {
    guard mainOnSdkNow else { return restartToApply() }
    if chosen {
      guard case .mode(let mode) = PermissionModeSetting.read(configNow.args), savedModeIs(mode) else { return }
      forgetModeFromChat()
    }
    if prepareToStart(), sdkMainRunningNow { restartSdk(asked: asked) }
  }

  /// The agent is up, in its pane or on the SDK (where the pane's phase stays idle).
  var agentIsUp: Bool { mainOnSdkNow ? sdkMainRunningNow : sessionIsUp }

  /// The mode the running agent works in, when it is known.
  var runningMode: MainSdkLive.Mode? {
    if mainOnSdkNow { return sdkMainRunningNow ? MainSdkLive.mode(talosHome: workersHome) : nil }
    guard sessionIsUp, let args = status.runningArgs, case .mode(let m) = PermissionModeSetting.read(args) else { return nil }
    return .init(mode: m, fromChat: false)
  }

  /// "Restart to apply": a cold restart of an agent that is up, decided again on the supervisor's queue (never starts a stopped one).
  func restartToApply() {
    if agentPlace.moveWaits { return notice = MacAgentNowText.restartWaits }
    guard prepareToStart() else { return }
    supervisor.startTicking()
    supervisor.restartColdIfLive()
  }

  /// Whether the agent is up and whether it is on a turn: what decides between saving, restarting and asking first.
  var permissionModeFollowUp: PermissionModeSetting.FollowUp {
    PermissionModeSetting.followUp(
      sessionUp: agentIsUp,
      turnRunning: mainOnSdkNow ? MainSdkLive.busy(sdkLiveData) : PermissionModeSetting.turnRunning(agentActivity: supervisor.status.agentActivity))
  }
}
