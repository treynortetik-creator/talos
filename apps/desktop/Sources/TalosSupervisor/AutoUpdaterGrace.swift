import Foundation
import TalosDesktopCore

/// #1827: the grace window. An update that is due while an agent is mid-turn used to wait for every thread to be idle at once, gave up after 2
/// hours and waited again, and on a Mac whose agents are always working never installed. Now the owner is told, the turns get
/// `AutoUpdate.graceWindow` (3 minutes) to end, and then the update installs and restarts the agents even if they are still working. All of
/// them idle sooner: it goes at once. Only the owner's own hands (keys in an attached client, a message just sent) still hold it
/// (`UpdateWaitReason.holdsPastGrace`). What the restart cuts off is saved first (`writeInterruptedMarker`) and told after it
/// (`restartedLine`, `settleRestartedThreads`).
extension AutoUpdater {
  /// A look that is not quiet: starts the window (and says so) the first time, and once it has run out turns the wait into an Update now that
  /// skips the thread wait. True when the window is over and the forced look should follow at once.
  func graceStep(_ ready: Ready, now: Double) -> Bool {
    guard let start = graceStart else {
      // not in a state to swap, or short of memory (#2115): no line that promises an install, no window, no prepare
      guard gateOK(ready), memoryAllows(ready) else { return false }
      graceStart = hooks.awake()
      hooks.post(AutoUpdate.graceLine(ready.manifest.version))
      audit("grace", ["version": ready.manifest.version, "for_s": "\(Int(AutoUpdate.graceWindow))"])
      return false
    }
    let remaining = start + AutoUpdate.graceWindow - hooks.awake()
    if remaining > 0 {
      // A poll just short of the deadline must not add another full interval or count quiet twice.
      if remaining < options.quietPoll { timer?.schedule(deadline: .now() + remaining, repeating: options.quietPoll) }
      return false
    }
    audit("grace_over", ["version": ready.manifest.version])
    forced = true
    graceOver = true
    forcedThreads = ForcedThreads(pressedAt: now)
    forcedThreads.skip = true
    forcedWait = QuietWait(since: now)
    forcedOwner = hooks.ownerActivity()
    forcedWhySaid = nil
    return true
  }

  /// Everything went quiet inside the window: the warning was already given, so the prepare follows at once.
  func graceQuiet(_ ready: Ready) {
    graceStart = nil
    guard gateOK(ready) else { return }
    audit("grace_quiet", ["version": ready.manifest.version])
    prepare(ready, owner: hooks.ownerActivity())
  }

  // MARK: the app's own state: no prepare, no line, every cycle

  /// Whether the app is in a state to swap (healthy, and Main can restart afterwards): the same two checks as right before the swap, asked BEFORE
  /// anything moves or is said. A no backs the update off (`gateBackoff`) and returns false.
  func gateOK(_ ready: Ready) -> Bool {
    if !skipsMainGates {  // #1872: with setup never finished and no Main up there is none to be healthy or to restart: only the other gates apply
      let sdk = forced && hooks.sdkMainUp()
      let pressed = ownerSkipsHealth(forced && forcedThreads.byOwner)
      if !(sdk || pressed || hooks.healthy()) {
        gateBackoff(ready, notHealthy: true)
        return false
      }
      if !(pressed && !hooks.mainIsUp()), !hooks.mainCanRestart() {
        gateBackoff(ready, notHealthy: false)
        return false
      }
    }
    gateFails = 0
    gateTold = false
    gateWhy = nil
    return true
  }

  /// The owner pressed Update now or Finish update (`pressed`) on a Mac whose agent does not run: the update may be what repairs it, so this
  /// app's own health is not asked before the swap. The proof after it is, and puts the old version back. That proof needs the Talos server,
  /// so with no answer from it nothing is begun: every release would fail it and be paused for a week.
  func ownerSkipsHealth(_ pressed: Bool) -> Bool { pressed && !hooks.healthy() && hooks.relayBuild() != nil }

  /// The owner pressed and the agent is down right now: when it is down afterwards too, that is not held against the release.
  func agentDownAtPress(_ pressed: Bool) -> Bool { pressed && !skipsMainGates && !hooks.healthy() && !hooks.mainIsUp() }

  /// The wait doubles from `postponeFor` up to `gateBackoffCap`; the owner is told once, in plain words. Nothing was moved, so nothing is put back.
  func gateBackoff(_ ready: Ready, notHealthy: Bool) {
    let now = hooks.awake()
    gateFails += 1
    let wait = min(options.postponeFor * pow(2, Double(gateFails - 1)), AutoUpdate.gateBackoffCap)
    // #1618: then only the connection is down; it is also all that stops the owner's own press (`ownerSkipsHealth`)
    let agentUp = notHealthy && (hooks.mainIsUp() || (forced && forcedThreads.byOwner))
    if forced { fail(!notHealthy ? AutoUpdate.cannotRestartLine : agentUp ? AutoUpdate.notConnectedLine : AutoUpdate.notHealthyLine) }
    audit("postponed", ["version": ready.manifest.version, "why": (notHealthy ? UpdateWaitReason.appNotHealthy : .mainWouldNotRestart).logToken, "retry_s": "\(Int(wait))"])
    if !gateTold {
      gateTold = true
      hooks.post(AutoUpdate.gateLine(ready.manifest.version, notHealthy: notHealthy, agentUp: agentUp))
    }
    forced = false
    let why = AutoUpdate.postponedWhy(notHealthy: notHealthy, agentUp: agentUp)
    gateWhy = why
    sayPostponed(ready, why: why)
    phase = .waiting(ready, QuietWait(since: ready.readyAt), notBefore: now + wait)
  }

  // MARK: the line after the restart

  var restartedPath: String { dir + "/update-restarted.json" }

  /// The threads in a turn in the background helper, as sdk-workers.json has them now (`busy`: in a turn). The helper restarts with the update, so
  /// these are the turns it cuts (the runner then resends a text-only turn once, or tells the thread). A file that cannot be read names none.
  func sdkBusyThreads() -> [String] {
    guard case .ok(let threads) = SdkWorkers.read(talosHome: options.talosHome) else { return [] }
    return threads.values.filter { $0.state == "busy" }.map(\.id).sorted()
  }

  /// Right before the swap starts: the threads this swap cuts (in a turn, or with background work running: `background`), for the new app
  /// to tell once. A 0600 file in the updater's folder, tied to this attempt (the version it is for, the app version it replaces, an id of its
  /// own). No threads: no file.
  func writeRestartedList(_ version: String) {
    let background = SdkWorkers.withBackgroundWork(talosHome: options.talosHome)
    let ids = Set(sdkBusyThreads() + background).sorted()
    guard !ids.isEmpty else { return clearRestartedList() }
    let o: [String: Any] = [
      "v": 1, "version": version, "from": options.appVersion ?? "", "attempt": UUID().uuidString, "threads": ids,
      "background": background, "tries": 0,
    ]
    guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return }
    try? AtomicFile.write(d, to: restartedPath, mode: 0o600)
  }

  /// The names of the threads whose background work the update `p` ended, from its own list, for the main chat's line.
  func stoppedWork(_ p: AutoUpdate.Pending) -> [String] {
    guard let data = FileManager.default.contents(atPath: restartedPath), data.count < 65_536,
      let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], o["v"] as? Int == 1, o["version"] as? String == p.version,
      o["from"] as? String == p.old_version
    else { return [] }
    return (o["background"] as? [String] ?? []).map(hooks.threadName)
  }

  /// The swap did not start, or was rolled back: no thread was restarted by it.
  func clearRestartedList() { try? FileManager.default.removeItem(atPath: restartedPath) }

  /// In the new app, once the update settled as done (and once more at the next launch for lines that failed): each listed thread gets
  /// `restartedLine`. Only a list for this version, written by the app version this one replaced. A line that went is taken off the list; the
  /// file goes when none is left, or after one retry (`tries`).
  func settleRestartedThreads(version: String, from: String? = nil) {
    restartedRetried = true  // this process has had its try: the retry of a failed line is the next launch's
    guard let data = FileManager.default.contents(atPath: restartedPath), data.count < 65_536,
      var o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], o["v"] as? Int == 1, o["version"] as? String == version,
      let ids = o["threads"] as? [String], from == nil || o["from"] as? String == from
    else { return clearRestartedList() }
    let tries = o["tries"] as? Int ?? 0
    let failed = Set(ids).sorted().prefix(64).filter { !hooks.postToThread($0, AutoUpdate.restartedLine(version)) }
    audit("restarted_told", ["threads": ids.joined(separator: ","), "failed": failed.joined(separator: ",")])
    guard !failed.isEmpty, tries < 1 else { return clearRestartedList() }
    o["threads"] = Array(failed)
    o["tries"] = tries + 1
    if let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) { try? AtomicFile.write(d, to: restartedPath, mode: 0o600) }
  }
}
