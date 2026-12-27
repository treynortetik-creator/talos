import Foundation
import TalosDesktopCore
import TalosSupervisor

/// #1432: with Main on the SDK the app runs no pane, so its own start returns before it launches anything and the background helper never
/// hears it. These are the app's two ways of telling the helper "start Main": the setup's Start again (and its wait's start request), and
/// the menu's Restart while Main is stopped. Both come from an owner's press, never from a timer; only
/// first setup asks once by itself, right after the person's sign-in (`OnboardingFlow.startsByItself`), and that never lifts an owner's Stop.
extension SupervisorController {
  /// The helper's published phase (`supervisor-status.json`) says stopped now: read at each call, like `sdkMainRunningNow`.
  var sdkHelperStoppedNow: Bool {
    guard agentPlace.onSdk else { return false }
    return SdkMainStop.helperStopped(FileManager.default.contents(atPath: workersHome + "/" + SdkMainStop.statusFile))
  }

  /// The ask is recorded with the start attempt on file RIGHT NOW (this thread, before the helper is sent anything), so a give-up of an earlier
  /// attempt is never taken for this one's, and this one's own is never taken for an earlier one's.
  private func noteSdkStartAsked() {
    supervisor.noteSdkStartAsked(startId: SdkMainStop.anyStartId(of: FileManager.default.contents(atPath: workersHome + "/" + SdkMainStop.statusFile)))
  }

  /// A person's Start (the menu's, "My agent now"'s, the setup's Start again) and the setup's start wait: the app's own start, and on the SDK also
  /// the helper's. It ends the person's older Stop on both sides: this one's, so no move hands it on afterwards, and the helper's.
  /// `asOwner`: the menu's, which needs no proof of the press. False = it did not start.
  @discardableResult func startFromPress(asOwner: Bool = false) -> Bool {
    noteSdkStartAsked()  // before the start: a give-up from before this press must not send Main back to its pane
    guard start() else { return false }
    if mainOnSdkNow { startSdkMainThroughHelper(asOwner: asOwner) } else { endStopAtHelper(asOwner: asOwner) }
    return true
  }

  /// A person started the agent in its window: a Stop the helper still has on file from before would keep it off at a later change to the SDK. With
  /// the runtime on the pane the helper's start only takes that Stop away. Without a press (`OwnerPress`) nothing is sent: the app's own start, a
  /// web message and a move leave the Stop.
  func endStopAtHelper(asOwner: Bool = false) {
    let marker = FileManager.default.contents(atPath: workersHome + "/" + SdkMainStop.stopMarkerFile)
    guard !mainOnSdkNow, !supervisor.status.mainFellBack, SdkMainStop.ownerStopMarker(marker), SuperviseAgentHost.shared.takeOwnerPress() || asOwner else { return }
    let cfg = supervisor.currentConfig()
    SuperviseAgentHost.shared.askToStartSdkMain(config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv), asOwner: true) { _, _ in }
  }

  /// #1655: the menu's Start is shown while SDK Main is stopped (the helper's phase says so and no host runs).
  var sdkStartOffered: Bool {
    RestartAgentMenu.offersStart(
      configured: configured, onSdk: agentPlace.onSdk, sdkMainRunning: sdkMainRunningNow, helperStopped: sdkHelperStoppedNow)
  }

  /// The menu's Start: the owner's own press, so the start runs as the owner at a terminal and lifts the owner's Stop.
  func startSdkMainFromMenu() {
    guard prepareToStart() else { return }
    startSdkMainThroughHelper(asOwner: true)
  }

  /// A stopped agent whose place changes to the SDK: the helper gets the Stop first, so the change does not start it (`helperHoldsStop`).
  func wireHelperStop() {
    let sup = supervisor, env = launchEnv
    let run = SuperviseAgentHost.shared.run, resolve = SuperviseAgentHost.shared.resolve
    sup.setHelperStop { [weak sup] quit in
      guard let cfg = sup?.currentConfig(), let r = resolve(cfg) else { return false }
      return SuperviseAgentRunner.run(
        arguments: quit ? SuperviseAgent.quitStopArguments : SuperviseAgent.stopArguments, command: r.command, env: r.env,
        home: SuperviseAgent.expandedHome(Self.talosHome(cfg: cfg, env: env), userHome: NSHomeDirectory()), timeout: 30, via: run
      ).ok
    }
  }

  /// Sends `talos-app supervise start` when Main runs on the SDK. A start that cannot be sent says so (`notice`), never silence.
  func startSdkMainThroughHelper(asOwner: Bool = false, finished: (@MainActor () -> Void)? = nil) {
    sdkStartRefusal = nil
    noteSdkStartAsked()  // before anything is sent: the attempt on file now is the old one
    guard mainOnSdkNow else { return finished?() ?? () }
    let cfg = supervisor.currentConfig()
    SuperviseAgentHost.shared.askToStartSdkMain(config: cfg, home: Self.talosHome(cfg: cfg, env: launchEnv), asOwner: asOwner) { [weak self] ok, note in
      defer { finished?() }
      guard !ok, let self else { return }
      // the helper refuses the app's start while the owner's Stop stands: that is not a failed send (the stop marker says so)
      let marker = FileManager.default.contents(atPath: self.workersHome + "/" + SdkMainStop.stopMarkerFile)
      let said = SupervisorNotice.sdkStartFailure(note: note, marker: marker)
      self.notice = said
      self.sdkStartRefusal = said
    }
  }
}
