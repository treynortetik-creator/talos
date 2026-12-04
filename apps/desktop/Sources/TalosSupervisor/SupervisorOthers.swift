import Foundation
import TalosDesktopCore

/// Ending the agents that block a start: another interactive claude in this agent folder (an old kit's tmux on the default socket, say), a
/// claude in a terminal session at Talos's own socket that Talos did not start for this folder, a leftover Telegram connector. Only what the
/// owner was shown and said yes to: the card's own targets, each signalled only while it is still the process that was looked at.
struct StopOthers {
  var targets: [OtherTarget]
  var termAt: Double
  var killed = false
}

extension Supervisor {
  /// The launch markers Talos reads back at the next app start to know a session is its own. A failed write is tried again, then said in the
  /// log: without them the next start would not attach to this very agent.
  func storeLaunchMarkers(fp: String, sessionId: String) {
    for (key, value) in [("talos_launch", fp), ("talos_session", sessionId)] {
      var stored = false
      for _ in 0..<3 where !stored { stored = host.setMarkerChecked(key, value) }
      if !stored { audit("marker_not_stored", ["key": key]) }
    }
  }

  /// The clones whose `apps/bridge/src/cli.ts` an old kit's launcher runs: the one the agent folder's `start-talos.sh` names on its
  /// `# talos-clone:` line, and the one this app recorded.
  func kitRoots(agentDir: String) -> [String] {
    var roots: [String] = []
    if let d = probe.readFile(agentDir + "/start-talos.sh"),
      let line = String(decoding: d, as: UTF8.self).split(separator: "\n").first(where: { $0.hasPrefix("# talos-clone: ") })
    {
      roots.append(String(line.dropFirst("# talos-clone: ".count)))
    }
    if let r = AgentFolderSetup.recordedCheckout(in: AutoSetup.recordFolders(home: options.home)) { roots.append(r.clone) }
    return roots
  }

  /// The interactive claudes in the agent folder that are not Talos's own, by a look at every process. `nil`: the look could not be made (the
  /// process table, or a terminal server that did not answer while the app uses tmux): nobody is not known, and the start is not allowed to
  /// treat it as nobody. A Claude with no old kit's sign is the owner's own: told once (log and phone), never a block and never stopped.
  func gatherFolderAgents(ourPgids: Set<Int32>) -> [FolderAgent]? {
    guard let table = probe.processTable() else { return nil }
    let dir = config.expandedAgentDir(home: options.home)
    var panes: [TmuxPane] = []
    if let tmux = options.tmuxPath {
      guard let read = probe.tmuxPanes(tmux: tmux) else { return nil }
      panes = read
    }
    let real = Self.realPath(dir) ?? dir
    let all = FolderAgents.find(
      agentDir: real, table: table, panes: panes, ourPgids: ourPgids, selfPids: [options.appPid], kitRoots: kitRoots(agentDir: real),
      requireTerminal: options.requireTerminal)
    noteAlsoOpen(all.filter { !$0.oldKitSign })
    return all
  }

  /// The owner's own Claude is open in the folder: the start goes on (a second Claude without the old kit's channels takes nothing from this
  /// agent). Said once per set of processes, in the log and to the phone.
  func noteAlsoOpen(_ open: [FolderAgent]) {
    let key = open.map { "\($0.pid)" }.sorted().joined(separator: ",")
    guard !open.isEmpty, doubt.alsoOpenTold != key else { return }
    doubt.alsoOpenTold = key
    audit("other_claude_in_folder", ["count": "\(open.count)"])
    _ = postToPhone { _ in BlockedText.alsoOpenLine }
  }

  /// Talos found a session at its own socket that is not provably its own: it does not attach on its own, and the start is blocked on it with
  /// the one answer Talos can give, Start anyway (use it as this agent). Never offered for Stop: it may be Talos's own.
  func refuseAttach(pid: Int32, why: String, cwd: String?) {
    host.detach()  // stop watching a pane that is not provably ours: its exit is not this agent's
    doubt.foreignPane = pid
    doubt.foreignCwd = cwd
    audit("attach_refused", ["why": why])
    enterBlocked([TakeoverCheck.Blocker(resource: .strangeSession, holderPid: pid, sessionPid: pid, folder: cwd)])
  }

  /// Start anyway on an earlier session: the owner says it is this agent's. It is attached to and marked "adopted" so the next start knows it.
  /// True when that was the answer (nothing else is started over it).
  func useEarlierSession(_ blockers: [TakeoverCheck.Blocker]) -> Bool {
    guard blockers.contains(where: { $0.resource == .strangeSession }) else { return false }
    doubt.attachAnyway = true
    audit("attach_anyway", [:])
    if attachLocked() {
      _ = host.setMarkerChecked("talos_launch", "adopted")  // not any launch's fingerprint: the next restart is cold
      return true
    }
    doubt.attachAnyway = false
    return doubt.attachUnknown  // tmux did not answer: the usual wait; anything else goes on to a start
  }

  func enterBlocked(_ shown: [TakeoverCheck.Blocker]) {
    var blockers = shown
    if doubt.stoppedOthers {
      // Talos ended an agent and one is there again: said on the card and in the log, never quietly ended again
      for i in blockers.indices where blockers[i].isStoppable { blockers[i].startedAgain = true }
      if blockers.contains(where: \.startedAgain) { audit("other_agent_started_again", [:]) }
    }
    if blockers.contains(where: { $0.resource == .folderUnknown }) { audit("folder_agents_unknown", [:]) }
    phase = .blocked(blockers)
    audit("blocked", ["holders": blockers.map { "\($0.resource.rawValue):\($0.sessionPid)" }.joined(separator: ",")])
    emit(.blocked(blockers))
    publish()
  }

  /// The Blocked card's "Stop it and continue". Only what the card showed is ended (`Blocker.stop`, each target re-checked by its start time
  /// when signalled): SIGTERM first and one SIGKILL after `Timings.stopGrace`. A process that is not the one shown is never signalled. Once
  /// every target is gone the start goes on, and is checked again.
  public func stopOthersAndContinue() {
    q.async {
      guard case .blocked(let shown) = self.phase, self.doubt.stopOthers == nil else {
        self.audit("stop_others_refused", ["phase": "\(self.phase)"])
        return
      }
      let targets = shown.filter(\.isStoppable).compactMap(\.stop)
      guard !targets.isEmpty else {
        self.audit("stop_others_refused", ["why": "nothing_shown_to_stop"])
        return
      }
      for t in targets {
        let sent = self.probe.signalOther(t, SIGTERM)
        self.audit("stop_other", ["mode": "\(t.mode)", "pid": "\(t.pid)", "sent": sent ? "yes" : "no"])
      }
      self.doubt.stopOthers = StopOthers(targets: targets, termAt: self.clock.now())
      self.doubt.stoppedOthers = true
      self.publish()
    }
  }

  /// Cancel on the Blocked card: nothing is ended, the start is given up like Stop.
  public func cancelBlocked() {
    q.async {
      guard case .blocked = self.phase else { return }
      self.doubt.stopOthers = nil
      self.phase = .stopped(.user)
      self.audit("blocked_cancelled", [:])
      self.publish()
    }
  }

  /// One look per tick while the targets leave. Gone: the start goes on. Still there after the grace: one SIGKILL; after twice the grace
  /// the owner is told it would not leave and nothing more is sent.
  func stopOthersTick(_ now: Double) {
    guard var s = doubt.stopOthers else { return }
    let alive = s.targets.filter { t in
      guard let snap = probe.snapshot(t.pid), !snap.zombie else { return false }  // a dead one waiting to be collected runs nothing
      return abs(snap.startTime - t.startTime) <= 1
    }
    if alive.isEmpty {
      doubt.stopOthers = nil
      audit("stop_others_done", [:])
      clearDeadBotPid()
      startColdLocked()
      return
    }
    if !s.killed, now - s.termAt >= timings.stopGrace {
      for t in alive { audit("kill_other", ["pid": "\(t.pid)", "sent": probe.signalOther(t, SIGKILL) ? "yes" : "no"]) }
      s.killed = true
      s.termAt = now
      doubt.stopOthers = s
    } else if s.killed, now - s.termAt >= timings.stopGrace {
      doubt.stopOthers = nil
      audit("stop_others_failed", ["pids": alive.map { "\($0.pid)" }.joined(separator: ",")])
      fail(.startFailed("Talos could not end the other agent (pid \(alive[0].pid)). Quit it yourself, then press Start."))
    }
  }

  /// A dead Telegram connector leaves its pid file; the file names no one now, so it is removed (moved aside and read first: a file that
  /// changed meanwhile is put back).
  func clearDeadBotPid() {
    guard let d = probe.readFile(botPidPath),
      let pid = Int32(String(decoding: d, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)), pid > 0,
      probe.snapshot(pid) == nil
    else { return }
    if probe.removeFileIfUnchanged(botPidPath, expected: d) { audit("bot_pid_cleared", ["pid": "\(pid)"]) }
  }
}
