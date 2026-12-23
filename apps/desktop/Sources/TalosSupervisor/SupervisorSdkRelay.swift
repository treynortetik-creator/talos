import Foundation
import TalosDesktopCore

/// Main on the SDK has no pane and no `Launch`, so `watchMain` never runs for it. Its bridge writes the same `status.json`, and this tick
/// raises the same one needs-you line from it: the relay out of reach for `MainRestartContract.relayDownS`, or another copy of Talos holding
/// the connection that long. Told once per outage, cleared when the bridge is back on the relay. Nothing is restarted.
extension Supervisor {
  func sdkRelayTick() {
    guard options.checksBridge, mainRuntime.active == .sdk, !mainRuntime.switching, !detached, !configUnreadable else {
      clearSdkRelayAlarm()
      mainRuntime.relayWatch = MainWatch()
      return
    }
    let awake = options.awake()
    if let status = sdkBridgeStatus() {
      if status.mode == .superseded {
        mainRuntime.relayWatch.observeTakenOver(status, awakeNow: awake)
      } else if status.relayConnected || status.lastCloseCode != nil || status.relayTrouble != nil {
        mainRuntime.relayWatch.observe(status: status, paneOutputAt: nil, awakeNow: awake)
      }
      // else it has not tried yet, or has no server to reach (Talos on this Mac only): not an outage
    }
    let relay = mainRuntime.relayWatch.relayDown(awakeNow: awake)
    guard relay.down else { return clearSdkRelayAlarm() }
    switch needsYou {
    case nil, .relayUnreachable?: break
    default: return  // something else has the one slot
    }
    let alarm = NeedsYou.relayUnreachable(relay.closeCode, relay.trouble, takenOver: relay.takenOver)
    needsYou = alarm  // also a newer reason, and quietly again after something cleared the slot
    guard !mainRuntime.relayTold else { return }
    mainRuntime.relayTold = true
    audit("needs_you", ["why": "relay"])
    emit(.needsYou(alarm))
  }

  /// Only the line this tick raised: a pane's own is `watchMain`'s.
  private func clearSdkRelayAlarm() {
    guard mainRuntime.relayTold else { return }
    mainRuntime.relayTold = false
    if case .relayUnreachable? = needsYou { needsYou = nil }
  }

  /// The status of the bridge that hosts SDK Main, while it can be believed: fresh, or the status of a bridge that was replaced
  /// (written again only when its reason changes, so its age says nothing), from a process that is there and is no later one with the same number.
  private func sdkBridgeStatus() -> BridgeStatus? {
    guard let data = probe.readFile(talosAppHome + "/status.json"), let status = BridgeStatus.decode(data),
      let process = probe.snapshot(status.pid), process.startTime <= status.updatedAt.timeIntervalSince1970 + 1
    else { return nil }
    switch status.health(now: Date(timeIntervalSince1970: options.wallClock() / 1000), pidAlive: { _ in true }) {
    case .healthy, .relayDown, .superseded: return status
    case .stale, .dead, .headless: return nil
    }
  }
}
