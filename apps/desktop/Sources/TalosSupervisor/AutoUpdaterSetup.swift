import Foundation
import TalosDesktopCore

/// #1872: a Mac whose setup never finished has no Main to be healthy or to restart, so the gates that ask for both kept its update away for good.
/// "Setup finished" is recorded once, the first time the app says it is (`Hooks.setupDone`: the first-start step is done; a bridge's
/// status.json is no proof, since a Mac stuck before sign-in runs one too). With no record the Main questions are skipped before the swap,
/// and the pending record says so (`Pending.setup_unfinished`) for the new app.
extension AutoUpdater {
  var setupMarkerPath: String { dir + "/setup-finished.json" }

  /// True while setup has never finished on this Mac. Notes the finish (a 0600 file, never removed) the first time it is seen.
  var setupUnfinished: Bool {
    if FileManager.default.fileExists(atPath: setupMarkerPath) { return false }
    guard hooks.setupDone() else { return true }
    let o: [String: Any] = ["v": 1, "at": ISOTime.string(hooks.wall())]
    if let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) {
      try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      if (try? AtomicFile.write(d, to: setupMarkerPath, mode: 0o600)) == nil { audit("setup_marker_not_written") }
    }
    audit("setup_finished")
    return false
  }

  /// The one rule for the Main questions, before the swap (the three gates) and after it (the new app): they are skipped only while setup has
  /// never finished AND Main is not up now. A Main that is up (a first-start step waiting on the bridge, a warning, a question) is held to the
  /// normal proof on both sides, so the old app never lets through an update the new app would roll back.
  var skipsMainGates: Bool { setupUnfinished && !hooks.mainIsUp() }

  /// The proof after a move, for the new app and for the catch-up: no Main is asked for when setup was unfinished with no Main up before it
  /// (`flagged`), and that is still so.
  func provenWithoutMain(_ flagged: Bool) -> Bool { flagged && skipsMainGates }

  /// Keeps the pending record's flag in step with `skipsMainGates` as of the last look before the swap (the prepare wrote it earlier: setup may
  /// have finished, or Main come up, since). This process owns the record until the swap starts.
  func syncUnfinishedFlag(_ unfinished: Bool) {
    guard var p = readPending(), (p.setup_unfinished == true) != unfinished else { return }
    p.setup_unfinished = unfinished ? true : nil
    if !writePending(p) { audit("setup_flag_not_written", ["version": p.version]) }
  }

  /// The health gate's signal, from the NEW app only: a pending update for this very version, and this app healthy. Written once,
  /// whole; the swap (in its own session) waits for it, and puts the previous app back without it.
  /// `restarts`: ask for the restarts onto the release first (not from a quick look, AutoUpdaterLooks.swift).
  func reportHealthIfDue(restarts: Bool = true) {
    guard let v = options.appVersion, let p = readPending(), ReleaseManifest.compare(p.version, v) == 0 else { return }
    let path = healthPath(v)
    guard !FileManager.default.fileExists(atPath: path), let commit = p.commit, let since = ISOTime.parse(p.started_at) else { return }
    guard healthyOnNewApp(p, commit: commit, since: since, restarts: restarts) else { return }
    let o: [String: Any] = ["v": 1, "version": v, "pid": Int(getpid()), "at": ISOTime.string(hooks.wall())]
    guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return }
    do {
      try AtomicFile.write(d, to: path, mode: 0o600)
      audit("healthy", ["version": v])
    } catch {
      audit("healthy_not_written", ["version": v])
    }
  }

  /// The new app's proof for an update of `p`, and the restarts that go before it. Main and the launchd helper are asked to restart onto the
  /// release as ever (nothing runs: nothing happens; on the SDK the helper's kickstart IS Main's restart), whatever the record says. A record
  /// made while setup was unfinished needs no Main or bridge when this app agrees (setup still unfinished here, Main not up): this app on the
  /// target version, with its supervisor ticking, is the proof, and no restart is waited for. Otherwise, and for a record without the flag,
  /// the normal proof applies.
  func healthyOnNewApp(_ p: AutoUpdate.Pending, commit: String, since: Double, restarts: Bool) -> Bool {
    // Main left running across the swap (tmux keeps it) still runs the old bridge: it restarts onto the release first
    if restarts { hooks.restartMainForUpdate(commit) }
    if restarts { _ = hooks.restartHelperOnto(commit) }  // #1827: the thread helper too, once per commit; it is kickstarted at once (a turn running in it is cut, as the design says); no proof waits on it
    if restarts, hooks.restartWaiting() { restartAgainSoon() }  // the helper install still runs: asked again in a second, not at the next look
    if provenWithoutMain(p.setup_unfinished == true) {
      audit("healthy_without_main", ["version": p.version])
      return true
    }
    let up = hooks.healthyAfterUpdate(commit, since)
    if up, !bridgeUpSaid {
      bridgeUpSaid = true
      audit("bridge_up", ["version": p.version])
    }
    return steadilyHealthy(up)
  }

  /// #1872: the launch look, for a Mac with no desktop.json (its updater timer never starts, so nothing else would write the health file, and
  /// the swap would roll the update back). It acts only when a pending record exists for THIS app's version (no record, or another version's:
  /// nothing changes, nothing is audited). Then it does what a tick does about that record: the health report, then settling. The
  /// swap helper is still alive at launch, so the first settle usually says "restarting": the look is then repeated every `launchLookEvery`
  /// seconds until the update settles, for at most `healthWait` plus a minute. `start()` and `stop()` end it. Async: the main thread calls it.
  public func launchLook() {
    queue.async {
      // a download's update is also looked at when THIS app is the old one: cut between two renames, its code folder may be missing
      guard let v = self.options.appVersion, let p = self.readPending(), p.archive == true || ReleaseManifest.compare(p.version, v) == 0
      else { return }
      self.cancelLaunchLook()
      guard !self.ownsPending, !self.lookOnce() else { return }
      let t = DispatchSource.makeTimerSource(queue: self.queue)
      let end = DispatchTime.now().uptimeNanoseconds + UInt64((self.options.healthWait + 60) * 1e9)
      t.schedule(deadline: .now() + self.options.launchLookEvery, repeating: self.options.launchLookEvery)
      t.setEventHandler { [weak self] in
        guard let self else { return }
        if self.lookOnce() || DispatchTime.now().uptimeNanoseconds >= end { self.cancelLaunchLook() }
      }
      self.launchLookTimer = t
      t.resume()
    }
  }

  /// One look; true when nothing is pending any more.
  func lookOnce(restarts: Bool = true) -> Bool {
    reportHealthIfDue(restarts: restarts)
    return settlePending()
  }

  /// Ends the re-looks (queue only; `start()` and `stop()` call it).
  func cancelLaunchLook() {
    launchLookTimer?.cancel()
    launchLookTimer = nil
  }
}
