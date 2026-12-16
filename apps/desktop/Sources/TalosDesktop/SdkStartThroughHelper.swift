import Foundation
import TalosDesktopCore
import TalosSupervisor

/// #1432: with Main on the SDK the app runs no pane, so its own start returns before it launches anything and the background helper never
/// hears it. These are the app's two ways of telling the helper "start Main": the setup's Start again (and its wait's start request), and
/// the menu's Restart while Main is stopped. Both come from an owner's press, never from a timer.
extension SupervisorController {
  /// The helper's published phase (`supervisor-status.json`) says stopped now: read at each call, like `sdkMainRunningNow`.
  var sdkHelperStoppedNow: Bool {
    guard mainOnSdkNow else { return false }
    return SdkMainStop.helperStopped(FileManager.default.contents(atPath: workersHome + "/" + SdkMainStop.statusFile))
  }

  /// What the setup's Start again and its start wait call: the app's own start, and on the SDK also the helper's. False = it did not start.
  func startFromPress() -> Bool {
    let ok = start()
    if ok { startSdkMainThroughHelper() }
    return ok
  }

  /// #1655: the menu's Start is shown while SDK Main is stopped (the helper's phase says so and no host runs).
  var sdkStartOffered: Bool {
    RestartAgentMenu.offersStart(
      configured: configured, onSdk: mainOnSdkNow, sdkMainRunning: sdkMainRunningNow, helperStopped: sdkHelperStoppedNow)
  }

  /// The menu's Start: the owner's own press, so the start runs as the owner at a terminal and lifts the owner's Stop.
  func startSdkMainFromMenu() {
    guard prepareToStart() else { return }
    startSdkMainThroughHelper(asOwner: true)
  }

  /// Sends `talos-app supervise start` when Main runs on the SDK. A start that cannot be sent says so (`notice`), never silence.
  func startSdkMainThroughHelper(asOwner: Bool = false, finished: (@MainActor () -> Void)? = nil) {
    sdkStartRefusal = nil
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
