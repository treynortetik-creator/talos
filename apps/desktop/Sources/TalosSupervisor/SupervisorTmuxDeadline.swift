import Foundation
import TalosDesktopCore

/// A start or a stop that waits on a tmux that does not answer is bounded: after `Timings.tmuxUnansweredDeadline` it ends as stopped with the
/// reason `.tmuxUnanswered`, which the menu and the setup screen say in plain words, with one button: Reset and start. Nothing waits silently.
extension Supervisor {
  /// The one-shot answer to a Blocked screen: start anyway, skipping the takeover check for this launch only. A cold start
  /// only (a crash restart never gets it), and never while Telegram is among the holders: that ban stands. The flag is
  /// spent by the next launch attempt of any kind, so a later start is checked again.
  public func startAnyway() {
    q.async {
      // The owner's way out while tmux does not answer: one start goes ahead over the unknown session.
      if self.doubt.attachRetry != nil || self.stoppedOnSilentTmux {
        self.doubt.attachRetry = nil
        self.host.allowStartOverUnknown()
        self.audit("start_anyway_unanswered", [:])
        self.startColdLocked()
        return
      }
      guard case .blocked(let blockers) = self.phase, !blockers.contains(where: { $0.resource == .telegram }) else {
        self.audit("start_anyway_refused", ["phase": "\(self.phase)"])
        return
      }
      if self.useEarlierSession(blockers) { return }
      self.skipTakeoverOnce = true
      self.audit("start_anyway", ["holders": blockers.map { "\($0.resource.rawValue):\($0.sessionPid)" }.joined(separator: ",")])
      self.startColdLocked()
      self.skipTakeoverOnce = false // whatever happened above (the lock was refused, say), the answer is spent
    }
  }

  /// The phase is a stop that gave up on tmux (the owner may start anyway, or reset).
  var stoppedOnSilentTmux: Bool {
    if case .stopped(.tmuxUnanswered) = phase { return true }
    return false
  }

  /// Stopped on a tmux that did not answer, or on a reset that did not work: tmux is looked at again in both.
  var lookingAgainAtSilentTmux: Bool {
    if case .stopped(.tmuxUnanswered) = phase { return true }
    if case .stopped(.tmuxResetFailed) = phase { return true }
    return false
  }

  /// What the status line says a start, a stop or a reset waits on, inside the deadline.
  var tmuxWaitNow: TmuxWait {
    if doubt.resetting { return .resetting }
    if doubt.stopRequest != nil, phase == .stopping { return .stopping }
    if doubt.attachRetry != nil, doubt.startWaitSince == nil { return .checking }
    if doubt.startWaitSince != nil, doubt.pendingAdopt != nil || doubt.attachRetry != nil {
      // one start over the unknown is offered only when nothing is known to run: a pane that may hold the agent is never started over
      return .starting(canStartAnyway: doubt.pendingAdopt == nil && doubt.attachRetry != nil)
    }
    return .none
  }

  /// Seconds the window's own clock may lag the monotonic one between two ticks before the Mac is taken to have slept.
  static let sleepGap: Double = 5

  /// The window counts awake time (`Options.awake`, which stops while the Mac sleeps) and unanswered looks. After a sleep the window starts over:
  /// the looks before it say nothing about tmux now.
  func restartWindowAfterSleep(_ now: Double) {
    let awake = options.awake()
    defer { doubt.lastTick = (now, awake) }
    guard let last = doubt.lastTick, (now - last.mono) - (awake - last.awake) > Self.sleepGap else { return }
    doubt.windowLooks = 0
    if doubt.startWaitSince != nil { doubt.startWaitSince = awake }
    if doubt.stopWaitSince != nil { doubt.stopWaitSince = awake }
    audit("tmux_window_restarted_after_sleep", [:])
  }

  /// True when it gave up (it has published and nothing more is done this tick). Runs after the tick's own looks: a tmux that answers this tick is
  /// never given up on. The silence it needs is `Supervisor.unreachableReads` unanswered looks and the time, both.
  func giveUpIfTmuxStaysSilent() -> Bool {
    let now = options.awake()
    let limit = timings.tmuxUnansweredDeadline
    let stopWaited = phase == .stopping && doubt.stopRequest != nil && (doubt.stopWaitSince.map { now - $0 >= limit } ?? false)
    let startHeld = (phase == .starting && doubt.pendingAdopt != nil) || (phase == .idle && doubt.attachRetry != nil)
    let startWaited = startHeld && (doubt.startWaitSince.map { now - $0 >= limit } ?? false)
    guard !doubt.resetting, stopWaited || startWaited, doubt.windowLooks >= Self.unreachableReads else { return false }
    audit("tmux_unanswered_gave_up", ["waiting": stopWaited ? "stop" : "start"])
    clearTmuxDoubt()
    phase = .stopped(.tmuxUnanswered)
    needsYou = nil
    doubt.nextSilentLook = clock.now() + Self.silentLookEvery
    publish()
    _ = postToPhone { SupervisorNotice.agentUnreachable(name: $0) }
    emit(.stopped(.tmuxUnanswered))
    return true
  }

  static let silentLookEvery: Double = 10

  /// After Talos gave up, tmux is looked at again every few seconds: an agent that kept running while tmux was silent is attached to again
  /// (no button, nothing started). `attachLocked` asks tmux, and says nothing when it does not answer. A tmux that answers that nothing runs ends
  /// the "can't reach it" card: the agent is plainly not started, with Start.
  func silentTmuxLook(_ now: Double) {
    guard lookingAgainAtSilentTmux, now >= doubt.nextSilentLook else { return }
    doubt.nextSilentLook = now + Self.silentLookEvery
    if attachLocked() { return audit("tmux_answered_agent_found", [:]) }
    guard !doubt.attachUnknown, !configUnreadable else { return }
    audit("tmux_answered_nothing_runs", [:])
    phase = .idle
    publish()
  }

  func clearTmuxDoubt() {
    doubt.pendingAdopt = nil
    doubt.attachRetry = nil
    doubt.stopRequest = nil
    doubt.startWaitSince = nil
    doubt.stopWaitSince = nil
    doubt.windowLooks = 0
    doubt.unreachable = TmuxDoubt.Unreachable()
    afterStop = nil
  }

  /// "Reset and start": end this user's own server for this socket (off the supervisor's queue: it waits on processes), then a cold start. Only from
  /// a state where nothing is running that Talos knows of; a copy that does not hold the lock never signals.
  public func resetAndStart() {
    q.async {
      let allowed: Bool
      switch self.phase {
      case .idle, .stopped, .blocked: allowed = true
      case .starting: allowed = self.doubt.pendingAdopt != nil
      case .stopping: allowed = self.doubt.stopRequest != nil
      default: allowed = false
      }
      guard allowed, !self.doubt.resetting, self.host.kind == .tmux else {
        self.audit("tmux_reset_refused", ["phase": "\(self.phase)"])
        return
      }
      guard self.tryLock() else {
        self.audit("tmux_reset_refused", ["why": "not_owner"])
        return
      }
      self.detached = false
      self.clearTmuxDoubt()  // nothing that waited on the silent window waits on, or ticks under, the reset
      self.doubt.resetting = true
      self.audit("tmux_reset_begin", [:])
      self.publish()
      self.options.resetHold?(true)  // the thread sessions' manager starts nothing on the server being ended
      let host = self.host
      DispatchQueue.global(qos: .userInitiated).async {
        let outcome = host.resetServer()
        self.q.async { self.finishReset(outcome) }
      }
    }
  }

  private func finishReset(_ outcome: TmuxResetOutcome) {
    doubt.resetting = false
    options.resetHold?(false)
    clearTmuxDoubt()
    if let l = launch { signaller.release(l.childPid) }
    launch = nil
    if outcome == .reset {
      audit("tmux_reset_done", [:])
      phase = .idle
      publish()
      return startColdLocked()
    }
    audit("tmux_reset_failed", ["why": String("\(outcome)".prefix(100))])
    // Only a server still listed after SIGKILL says to restart the Mac. A reset that could not look leaves the plain "can't reach it" card; either
    // way tmux is looked at again, so an agent that kept running comes back.
    let reason: StopReason = outcome == .stillRunning ? .tmuxResetFailed : .tmuxUnanswered
    doubt.nextSilentLook = clock.now() + Self.silentLookEvery
    phase = .stopped(reason)
    publish()
    emit(.stopped(reason))
  }
}
