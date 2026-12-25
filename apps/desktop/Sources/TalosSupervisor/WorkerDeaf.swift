import Foundation
import TalosDesktopCore

/// The deaf-thread alarm on the Mac (`DeafWatch`): a thread's pane shows something Talos does not type into, so its messages wait. Every
/// tick the pane is read for each worker (`advance`), whether or not anything wants to type: a thread that only gets scheduled runs is as
/// deaf as one that gets messages. A session that is at work (`deafAtWork`: its conversation or a helper's moves) is never called deaf,
/// whatever stands under its input box: its messages wait for the end of the turn. One that is not, and whose screen the typing guard has
/// refused for its own sake for `options.deafAfter.notice` seconds, is listed in `deaf-threads.json` (`talos-app doctor`, the Health page,
/// `workers.status`). After `.needsYou` seconds Talos restarts it by itself, with its conversation and the waiting message, at most once
/// in `options.deafRestartEvery` (`restartStuck`). Only when that did not help, or cannot be done now, does the owner hear of it: Needs
/// you (the phone and the thread list read `waitingOn`), with Restart on it, and the Mac's banner while a message of theirs is stuck.
struct DeafState {
  var watch = DeafWatch()
  /// The guard's reason for the last key it refused for this pane (`guardRead`).
  var lastWhy: String?
  /// When (awake clock) the guard last refused a key for the screen's own sake: a plain screen read that looks fine does not end the run
  /// within `refusalWins` of it (the guard reads the colours, the screen read does not).
  var lastRefusalAwake: Double?
  /// This run's event for the Mac's own banner went out (`applyDeafSteps`). Cleared when the run ends.
  var shown = false
  /// The last look at the conversation's files (awake clock), and what it found (wall clock; nil: no file). `moved`: the pane has another
  /// conversation open than the one Talos knows.
  var wroteLook: (at: Double, last: Double?, moved: Bool)?
  /// When (awake clock) Talos last restarted this session for its screen, and when it last looked whether it may. Both outlive the pane;
  /// the first is in `notice.json` too (`stuckRestartKind`), for a relaunch.
  var restartedAt: Double?
  var restartLookAt: Double?
}

extension WorkerManager {
  /// One look at the worker's pane.
  func noteDeafScreen(_ id: String, rows: [String], busy: Bool) {
    // a session on its way out (a park, a restart) is watched no more
    guard let r = rt[id], WorkersFile.liveStates.contains(r.entry.state) else { return }
    // a real dialog or prompt is up (it has its own card and line), or the owner scrolled back: no evidence either way
    if r.needsYouPrompt != nil || r.promptWatch.current != nil || r.copyHold.since != nil { return }
    if DialogMatcher.liveScreen(rows).isDialog || PromptDetector.detect(rows) != nil { return }
    var look = DeafWatch.look(rows)
    // a box at column 0 holding text under a row Talos does not know says nothing: the colours tell (one more read, only when it looked deaf)
    if case .deaf = look { look = DeafWatch.look(rows, escaped: paneRows(id)) }
    switch look {
    case .none: return
    case .clear:
      // the guard's read of the same pane, with its colours, refused a key a moment ago: the key's read wins over this plain one
      if let at = rt[id]?.deaf.lastRefusalAwake, awake() - at < Self.refusalWins { return }
      deafLook(id, deaf: false)
    case .deaf(let why):
      if deafAtWork(id, busy: busy) { return deafLook(id, deaf: false) }
      // a turn can hide the box: a screen with no box is let go while one runs
      if busy, why == "no_input_box" { return }
      // the owner's own typing in an attached window is the owner's, not a screen Talos does not know
      if ownerIsTyping(id) { return }
      rt[id]?.deaf.lastWhy = why
      deafLook(id, deaf: true)
    }
  }

  /// The session is at work (`DeafWatch.atWork`). Its files are looked at every few seconds at most, and only while its screen looks deaf.
  func deafAtWork(_ id: String, busy: Bool) -> Bool {
    guard let r = rt[id] else { return false }
    var look = r.deaf.wroteLook
    if look == nil || awake() - (look?.at ?? 0) >= 5 {
      let dir = WorkerMcp.claudeDir(home: options.home, env: baseEnv())
      let live = SessionTranscript.liveId(pid: Int(r.entry.pane_pid), claudeDir: dir) ?? r.entry.session_id
      let last = live.flatMap { SessionTranscript.lastWrite(sessionId: $0, folder: r.entry.cwd, claudeDir: dir) }
      look = (awake(), last, live?.lowercased() != r.entry.session_id?.lowercased())
      rt[id]?.deaf.wroteLook = look
    }
    let since = look?.last ?? r.entry.turn_started_at.flatMap { ISOTime.parse($0) }
    return DeafWatch.atWork(silentFor: since.map { max(0, now() - $0) }, busy: busy, waits: options.deafAtWork)
  }

  /// One look, from the screen read or from a key the guard refused for the screen's own sake: what became due is done.
  func deafLook(_ id: String, deaf: Bool) {
    guard var w = rt[id]?.deaf.watch else { return }
    w.noticeAfter = options.deafAfter.notice
    w.needsYouAfter = options.deafAfter.needsYou
    w.recoverAfter = options.deafAfter.recover
    let steps = w.observe(deaf: deaf, awake: awake(), wall: now())
    rt[id]?.deaf.watch = w
    applyDeafSteps(id, steps, deaf: deaf)
  }

  /// How long a refused key outweighs a screen read that looks fine (seconds).
  static let refusalWins: Double = 5

  /// What became due on the watch: listed, restarted or flagged, or over. `deaf`: what this look said; only a deaf one may restart it.
  func applyDeafSteps(_ id: String, _ steps: [DeafWatch.Step], deaf: Bool) {
    for step in steps {
      switch step {
      case .notice: audit("deaf_thread thread=\(id) step=notice why=\(rt[id]?.deaf.lastWhy ?? "unknown")")
      case .needsYou:
        if restartStuck(id) { return }
        audit("deaf_thread thread=\(id) step=needs_you")
        dirty = true  // `needs_you` reaches workers.json (Runtime.persisted), from when the refusals began
        publish()
      case .recovered:
        audit("deaf_thread thread=\(id) step=recovered")
        rt[id]?.deaf.shown = false
        dirty = true
      }
    }
    guard rt[id]?.deaf.watch.needsYou == true else { return }
    if deaf, steps.isEmpty, restartStuck(id) { return }  // what held the restart back may be over
    // the Mac's banner: once a run, and only when an owner message is stuck, asked again at every look
    if rt[id]?.deaf.shown != true, ownerMessageStuck(id) {
      rt[id]?.deaf.shown = true
      publish()  // what a reader of the event asks for is already there
      emit(.needsYou(thread: id, prompt: WorkerNotice.refusedKind))
    }
  }

  /// Restarts a stuck session by itself: its conversation is kept, and the message it is owed is typed into the new one. Not within
  /// `deafRestartEvery` of the last such restart, nor while something it started still runs, the owner's own text is in its box, or its
  /// pane has moved to a conversation Talos has no id for (the restart would bring back the old one). Looked at once a minute at most (it
  /// reads the process table). True: the restart is on its way, and this run is over.
  func restartStuck(_ id: String) -> Bool {
    guard let r = rt[id], !r.adoptPending, WorkersFile.liveStates.contains(r.entry.state) else { return false }
    if let at = r.deaf.restartedAt, awake() - at < options.deafRestartEvery { return false }
    if let at = r.deaf.restartLookAt, awake() - at < 60 { return false }
    rt[id]?.deaf.restartLookAt = awake()
    var records = readNotices(id)
    if let at = records[Self.stuckRestartKind]?.at, (0..<options.deafRestartEvery).contains(now() - at) { return false }
    guard backgroundWork(id)?.count == 0, r.deaf.wroteLook?.moved != true,
      !holdsOwnerDraft(id, (r.fullScreen ?? "").components(separatedBy: "\n"))
    else {
      audit("deaf_thread thread=\(id) step=restart_held")
      return false
    }
    rt[id]?.deaf.restartedAt = awake()
    records[Self.stuckRestartKind] = NoticeRecord(at: now(), open: false)
    writeNotices(id, records)
    _ = rt[id]?.deaf.watch.end()
    rt[id]?.deaf.shown = false
    dirty = true
    // after this tick, which still writes the state it read. At once, not after the turn: this pane may never read as quiet
    queue.async { [weak self] in
      guard let self, !self.stopped, self.lockFd >= 0, self.published().active, let r = self.rt[id],
        WorkersFile.liveStates.contains(r.entry.state)
      else { return }
      self.audit("worker_restart_stuck thread=\(id)")
      self.rt[id]?.afterPark = "restart"
      self.noteStopped(id, reason: "control")
      self.beginPark(id, reason: "control")
      self.publish()
    }
    return true
  }

  /// The record in `notice.json` of the last restart for a stuck screen.
  static let stuckRestartKind = "stuck restart"

  /// A message of the owner's own has waited `deafOwnerWait` for this thread and is still unread, as the bridge says it now: what this app
  /// is owed or has typed does not say whether the session has read the message.
  func ownerMessageStuck(_ id: String) -> Bool {
    OwnerWaiting.read(talosHome: options.talosHome, thread: id, now: now()).stuck(now: now(), wait: options.deafOwnerWait)
  }

  /// A key meant for this pane was refused: its reason is kept, and for the screen's own sake it is counted (per hour, for the doctor and
  /// the Health page).
  func countDeafRefusal(_ id: String, why: String) {
    rt[id]?.deaf.lastWhy = why
    guard DeafWatch.isDeaf(why: why) else { return }
    rt[id]?.deaf.lastRefusalAwake = awake()
    rt[id]?.deaf.watch.countRefusal(wall: now())
  }

  /// A refused pointer is a look too (`noteHeldPointer(.refused)`, which has asked `deafAtWork`).
  func noteRefusedPointer(_ id: String) {
    guard DeafWatch.isDeaf(why: rt[id]?.deaf.lastWhy) else { return }
    deafLook(id, deaf: true)
  }

  /// A flagged run ends with its pane (a restart, a park, an exit).
  func endDeafRun(_ id: String) {
    guard rt[id]?.deaf.watch.noticed == true else { return }
    applyDeafSteps(id, rt[id]?.deaf.watch.end() ?? [], deaf: false)
  }

  /// The runs the last copy of the app left (`deaf-threads.json`), read once, before this copy writes the file: from then on it is this
  /// copy's, and its next write says what is so now, "none" included.
  func takeSavedDeafRuns() -> [String: Double] {
    let saved = DeafThreadsFile.runs(DeafThreadsFile.read(talosHome: options.talosHome), now: now())
    if !saved.isEmpty { deafFile = (0, "from the last copy") }
    return saved
  }

  /// A listed thread's run goes on after a relaunch from when it began.
  func restoreDeaf(_ id: String, savedSince: Double?) {
    guard let since = savedSince else { return }
    rt[id]?.deaf.watch.restore(sinceWall: since, wall: now())
  }

  /// `deaf-threads.json`: the threads past the notice wait, with since when and the hour's refusals. Written when the set changes and
  /// every `DEAF_FILE_WRITE_MS` while any is listed; an empty one once the last is gone, so nothing stale reads as now.
  func refreshDeafFile() {
    let wall = now()
    var listed: [String: (sinceMs: Double, refusals1h: Int)] = [:]
    for (id, r) in rt where r.deaf.watch.noticed && Self.offerStates.contains(r.entry.state) {
      guard let since = r.deaf.watch.sinceWall else { continue }
      listed[id] = (since * 1000, r.deaf.watch.refusalsInLastHour(wall: wall))
    }
    let sig = listed.keys.sorted().joined(separator: ",")
    if sig.isEmpty && deafFile.sig.isEmpty { return }
    if sig == deafFile.sig && awake() - deafFile.at < 15 { return }
    let bytes = DeafThreadsFile.encode(at: wall * 1000, threads: listed)
    do {
      try AtomicFile.write(bytes, to: options.talosHome + "/" + DeafThreadsFile.name, mode: 0o600)
    } catch {
      audit("deaf_file_not_written error=\"\(WorkerNotice.logValue("\(error)"))\"")
    }
    deafFile = (awake(), sig)
  }
}
