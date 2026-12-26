import Foundation
import TalosDesktopCore

/// Row 12 of "every prompt shows up in the app": Main's start that stalls, a resume that fails and a start that cannot be made are a plain
/// line in the default thread, through `postToPhone` (`talos-app post`, run by this app, so Main's bridge is not needed; the Mac's own system
/// row when that is not possible). The Mac's menu notice stays beside it. No button rides on the line: the phone's restart, `restart_main`
/// and a card tap all go through Main's bridge, and that is what is not up here. The line names the Mac's menu item instead.
extension Supervisor {
  /// The events that are row 12's, from `emit` (the one place every event passes): a stall, a resume that failed, a start that was not made.
  func postStartLineIfDue(_ e: Event) {
    switch e {
    case .needsYou(.startStalled):
      // the real wait (a pause for an unanswered tmux is part of it), not the configured one: "after 12 minutes", not "after 2"
      let waited = launch.map { clock.now() - $0.startedAt } ?? timings.startWait
      postStartLine(.startStalled) { SupervisorNotice.startStalledLine(agentName: $0, waited: waited) }
    case .resumeFailed: postStartLine(.resumeFailed) { SupervisorNotice.resumeFailedLine(agentName: $0) }
    case .stopped(let r):
      if case .startFailed = r, r.startDetail != SupervisorNotice.anotherInstanceDetail {
        postStartLine(.couldNotStart) { SupervisorNotice.couldNotStartLine(agentName: $0) }
      }
    default: break
    }
  }

  /// One line of `kind`, spaced like the request lines (at most one per `MainRestartCheck.phoneLineGap`, one post at a time) on this
  /// gate's own clock. A line that may not go is dropped and the audit log says so.
  func postStartLine(_ kind: MainRestartCheck.PhoneLine, _ text: @escaping (String?) -> String) {
    // a restart the owner asked for that then stalls or fails already gets its own line (`followRequest`): two voices would disagree
    guard recovery.restartCheck.following == nil else { return audit("start_line_skipped", ["kind": kind.rawValue, "why": "restart_request"]) }
    guard recovery.startLines.take(kind, awake: options.awake()) else {
      audit("start_line_dropped", ["kind": kind.rawValue, "why": recovery.startLines.inFlight ? "in_flight" : "spaced"])
      return
    }
    audit("start_line_post", ["kind": kind.rawValue])
    let me = WeakRef(self)
    postStopLine(text, done: { me.value?.recovery.startLines.finished() })
  }

  /// A line that says Main is not up. One that clearly failed to go out (a Mac that starts before its network is up) is sent again, waiting
  /// longer each time, until it has gone out or Main is no longer stopped (#2090; the Mac twin of the bridge's `notice-outbox.ts`). A newer
  /// one takes its place. A post that timed out may have gone through, so it is never sent again.
  func postStopLine(asTalos: Bool = false, _ text: @escaping (String?) -> String, done: (@Sendable () -> Void)? = nil) {
    recovery.stopLineRun += 1
    recovery.stopLine = StopLine(text: text, asTalos: asTalos)
    sendStopLine(done: done)
  }

  private func sendStopLine(done: (@Sendable () -> Void)? = nil) {
    guard let line = recovery.stopLine else { return }
    recovery.stopLine?.retryAt = nil
    let run = recovery.stopLineRun
    let me = WeakRef(self)
    if line.asTalos { return postAsTalos(line.text(nil)) { me.value?.stopLineSettled(run, $0) } }
    postToPhone(line.text, done: done, settled: { me.value?.stopLineSettled(run, $0) })
  }

  /// A fixed line as Talos's own row, signed here. `talos-app post` goes through Main's bridge, which may be down with Main, and would say
  /// it as the agent; it is only the way out when the Mac cannot make the row (no key, no server).
  func postAsTalos(_ line: String, settled: (@Sendable (PostOutcome) -> Void)? = nil) {
    let env = launchEnv().merging(["TALOS_APP_HOME": talosAppHome]) { _, b in b }
    let thread = config.notifyThread ?? CrashPost.readAppConfig(probe.readFile(talosAppHome + "/config.json")).defaultThread
    if postSystemRow(line, thread: thread, env: env, answered: settled) { return }
    postToPhone({ _ in line }, settled: settled)
  }

  /// Each tick: Main that stopped several times in a row has run again for `runsAgainAfter`, so the owner hears it (when the stop was
  /// told), and the next such stop is a new one. A start that crashes at once says nothing: the stop still stands.
  func runsAgainTick(_ now: Double) {
    guard recovery.crashLoopPosted || recovery.saidStopped else { return }
    guard phase == .running || (mainRuntime.active == .sdk && !mainRuntime.fellBack && mainRuntime.sdkUp) else {
      recovery.runsAgainSince = nil
      return
    }
    let since = recovery.runsAgainSince ?? now
    recovery.runsAgainSince = since
    guard now - since >= Self.runsAgainAfter else { return }
    let told = recovery.saidStopped
    recovery.crashLoopPosted = false
    recovery.saidStopped = false
    recovery.runsAgainSince = nil
    if told { postAsTalos(CrashPost.runsAgain) }
  }

  static let runsAgainAfter: Double = 60

  private func stopLineSettled(_ run: Int, _ outcome: PostOutcome) {
    guard run == recovery.stopLineRun, var line = recovery.stopLine else { return }
    guard outcome == .failed else {
      if line.asTalos { recovery.saidStopped = true }
      recovery.stopLine = nil
      return
    }
    let wait = StopLine.wait(tries: line.tries)
    line.tries += 1
    line.retryAt = options.awake() + wait
    recovery.stopLine = line
    audit("stop_line_retry", ["tries": "\(line.tries)", "in_s": "\(Int(wait))"])
  }

  /// Each tick: the line that failed goes again when its wait is over, and is dropped when it is no longer true.
  func stopLineTick() {
    guard let at = recovery.stopLine?.retryAt else { return }
    switch phase {
    case .stopped(let r) where r != .user: break
    case .starting where needsYou == .startStalled: break
    case .starting where mainRuntime.fellBackTell != nil, .idle where mainRuntime.fellBackTell != nil: break  // the SDK gave up, its pane is not up yet
    case .starting, .cleaningUp, .waitingToRestart, .stopping: return  // on its way somewhere: decided when it has got there
    default:
      recovery.stopLine = nil
      return audit("stop_line_dropped", ["why": "not_stopped"])
    }
    if options.awake() >= at { sendStopLine() }
  }
}

/// The line `postStopLine` has not got out yet.
struct StopLine {
  let text: (String?) -> String
  /// Sent as Talos's own row (`postAsTalos`).
  var asTalos = false
  var tries = 0
  /// When it goes again, on the awake clock; nil while a post is under way.
  var retryAt: Double?

  /// 5 s, 10, 20, ... up to 5 minutes, as on Linux.
  static func wait(tries: Int) -> Double { min(300, 5 * pow(2, Double(min(tries, 6)))) }
}
