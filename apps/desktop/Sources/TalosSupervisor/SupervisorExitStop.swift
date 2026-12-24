import Foundation
import TalosDesktopCore

/// How a child's exit, a restart and a stop run: the exit handling, the clean-up of the dead group, the restart after it, and the stop with
/// its grace and its deadline. The state they share (`cleanup`, `stopDeadline`, `stopThen`, `lastExit`) stays in `Supervisor.swift`.
extension Supervisor {
  func handleExit(_ info: ExitInfo) {
    guard !detached, let l = launch, info.pid == l.childPid else { return }
    lastExit = info
    let now = clock.now()
    if !tryLock() {
      // Passive: another supervisor owns this session and restarts it. Never signal or start; re-attach later.
      audit("exit_passive", ["pid": "\(info.pid)"])
      launch = nil
      phase = .idle
      passiveReattach = true
      publish()
      return
    }
    previousChild = (l.childPid, l.leaderStart)
    audit(
      "exit",
      [
        "pid": "\(info.pid)", "code": info.code.map { "\($0)" } ?? "-", "signal": info.signal.map { "\($0)" } ?? "-",
        "host_lost": info.hostLost ? "1" : "0",
      ])

    if phase == .stopping { return continueStop(now) }
    if stopsForOwnerExit(l) { return }
    if case .cleaningUp = phase { return }

    var lm = l
    recordHolders(&lm)
    launch = lm
    let holders = lm.holders
    if info.hostLost { nextRestartIsCold = true }

    let rows = info.lastRows.isEmpty ? (host.visibleRows() ?? []) : info.lastRows
    // The CLI's resume error means a failed `--resume` only on an exit at the start (within the contract's window of the spawn,
    // a start still on its warning included), as for a thread session (`WorkerManager.exited`). A session that ran and then crashed with those words on its screen
    // (a transcript that quotes them) crashed: it is restarted, and its conversation is not declared gone.
    let atTheStart = now - l.startedAt <= timings.resumeMissingWindow
    noteConversation(l.sessionId, folder: l.agentDir)  // a first message typed just before the crash
    // A failed start the next launch can mend, once each (`sessionTrouble`); not when the owner turned restarts off.
    if atTheStart, config.autoRestart,
      sessionTrouble(
        l.resumeId.map { .resume($0) } ?? .newSession(l.sessionId), l.sessionId, folder: l.agentDir, env: launchEnv(), rows: rows)
    {
      restartAfterCleanExit = false
      restartAt = now
      return beginCleanup(pgid: l.childPid, holders: holders, now: now, then: .restart)
    }
    if atTheStart, let rid = l.resumeId, DialogMatcher.resumeMissing(rows) {
      return resumeMissingStop(rid, pgid: l.childPid, holders: holders, now: now)
    }
    guard config.autoRestart else {
      return beginCleanup(pgid: l.childPid, holders: holders, now: now, then: .stop(.crashedNoAutoRestart, closeHost: false))
    }
    // Exit code 0 (no signal, the host not lost) is Main ending by itself, not a crash: claude also exits 0 after a self-update.
    // The contract's rule (packages/protocol/src/supervisor.ts, `MAIN_RESTART`), the same on Linux: it restarts at the first backoff
    // step, never counts toward the crash loop and never brings the automatic restore. Its own cap: more than
    // `cleanExitsPerHour` of them in an hour stops Main (`clean_exit_loop`), with one line to the phone and nothing restored.
    // (With auto-restart off no exit restarts Main, a clean one included: the guard above.)
    let clean = info.code == 0 && info.signal == nil && !info.hostLost
    if clean {
      cleanExits = (cleanExits + [now]).filter { now - $0 < timings.cleanExitWindow }
      guard cleanExits.count <= timings.cleanExitsPerHour else {
        audit(MainRestartContract.cleanExitLoop, ["exits": "\(cleanExits.count)"])
        let at = CrashPost.clockTime(Date())
        postStopLine { _ in CrashPost.cleanExitLoop(at: at) }
        return beginCleanup(pgid: l.childPid, holders: holders, now: now, then: .stop(.cleanExitLoop, closeHost: false))
      }
      restartAfterCleanExit = true
      attempt = -1  // a crash after it starts the steps over too
      let delay = timings.backoff.delay(attempt: 0, unit: random())
      restartAt = now + delay
      emit(.restarting(attempt: 0, delay: delay))
      return beginCleanup(pgid: l.childPid, holders: holders, now: now, then: .restart)
    } else {
      // Only the restart count is the crash loop. The auto-confirm cap ends the pressing, not the restarting: past it the restart
      // still happens and its warning waits for the owner (`AutoConfirmGuard` refuses with `rateLimited`: the card, the popup, the
      // phone line). Stopping there called three answered restarts in an hour a crash loop and put back the last good setup.
      guard loop.mayRestart(now: now) else {
        audit("crash_loop", ["restarts": "\(loop.restartsInWindow(now: now))", "confirms": "\(loop.autoConfirmsInWindow(now: now))"])
        postCrashLoopOnce()
        emit(.stoppedRestarting)
        return beginCleanup(pgid: l.childPid, holders: holders, now: now, then: .stop(.crashLoop, closeHost: false))
      }
    }
    restartAfterCleanExit = false
    attempt = timings.backoff.nextAttempt(previous: attempt, runStartedAt: l.startedAt, crashAt: now)
    let delay = timings.backoff.delay(attempt: attempt, unit: random())
    restartAt = now + delay
    emit(.restarting(attempt: attempt, delay: delay))
    beginCleanup(pgid: l.childPid, holders: holders, now: now, then: .restart)
  }

  func beginCleanup(pgid: Int32, holders: [Holder], now: Double, then: AfterCleanup) {
    signaller.signal(pgid, SIGTERM)
    cleanup = Cleanup(pgid: pgid, deadline: now + timings.cleanupWait, holders: holders, then: then)
    phase = .cleaningUp
    continueCleanup(now)
    publish()
  }

  func holderGone(_ h: Holder) -> Bool {
    guard let s = probe.snapshot(h.pid) else { return true }
    return abs(s.startTime - h.start) > 1
  }

  func continueCleanup(_ now: Double) {
    guard let c = cleanup else { return }
    let groupGone = !signaller.alive(c.pgid)
    let holdersGone = !c.holders.isEmpty && c.holders.allSatisfy(holderGone)
    guard groupGone || holdersGone || now >= c.deadline else { return }
    if !groupGone {
      signaller.signal(c.pgid, SIGKILL)
      audit("cleanup_kill", ["pgid": "\(c.pgid)"])
    }
    cleanup = nil
    switch c.then {
    case .restart:
      // The dead group is gone; stop owning its pgid (it stays in the takeover whitelist as the just-exited child).
      signaller.release(c.pgid)
      phase = .waitingToRestart
      if let at = restartAt, now >= at {
        restartAt = nil
        doRestart(now)
      }
    case .stop(let reason, let close, let announcing):
      finishStop(reason, closeHost: close, announcing: announcing)
    }
  }

  func doRestart(_ now: Double) {
    let afterCleanExit = restartAfterCleanExit
    restartAfterCleanExit = false
    if !afterCleanExit, !restartIsRetry { loop.recordRestart(now: now) }
    restartIsRetry = false
    let kind: StartKind = nextRestartIsCold ? .cold : .supervisorRestart
    if nextRestartIsCold {
      cachedLaunchEnv = nil
      nextRestartIsCold = false
    }
    audit("restart", ["attempt": "\(attempt)", "kind": kind.rawValue])
    restartingAfterCrash = true
    launchingAfterCleanExit = afterCleanExit
    launchLocked(kind: kind)
    restartingAfterCrash = false
    launchingAfterCleanExit = false
  }

  // MARK: stop

  func beginStop(reason: StopReason, closeHost: Bool) {
    guard tryLock() else {
      audit("stop_refused_passive", [:])
      emit(.actionRefusedNotOwner)
      return
    }
    // a retry that stands (an unanswered attach or start) looks first: a Stop never ignores an agent tmux has not answered about
    if resolveDoubtBeforeStop(reason, closeHost) { return }
    guard let l = launch, isLive else {
      if reason == .user, host.kind == .tmux, closeHost, !host.closeChecked() { return waitForKill(reason, closeHost) }
      phase = .stopped(reason)
      emit(.stopped(reason))
      publish()
      let a = afterStop
      afterStop = nil
      a?()
      return
    }
    restartAt = nil
    cleanup = nil
    stopThen = reason
    stopCloseHost = closeHost
    stopDeadline = clock.now() + timings.stopGrace
    phase = .stopping
    signaller.signal(l.childPid, SIGTERM)
    audit("stop", ["reason": "\(reason)"])
    continueStop(clock.now())
    publish()
  }

  func continueStop(_ now: Double) {
    guard let l = launch, let deadline = stopDeadline else { return }
    let gone = !signaller.alive(l.childPid)
    guard gone || now >= deadline else { return }
    if !gone { signaller.signal(l.childPid, SIGKILL) }
    stopDeadline = nil
    finishStop(stopThen, closeHost: stopCloseHost)
  }

  func finishStop(_ reason: StopReason, closeHost: Bool, announcing: Event? = nil) {
    // The group is gone: forget it, so its pid number can never whitelist someone else's session later.
    if let l = launch { signaller.release(l.childPid) }
    if let p = previousChild { signaller.release(p.pgid) }
    previousChild = nil
    launch = nil
    if closeHost, !host.closeChecked() { return waitForKill(reason, closeHost) }
    phase = .stopped(reason)
    publish()
    if let e = announcing { emit(e) }  // after the status: a listener that reads it sees the stop
    emit(.stopped(reason))
    let a = afterStop
    afterStop = nil
    a?()
  }
}
