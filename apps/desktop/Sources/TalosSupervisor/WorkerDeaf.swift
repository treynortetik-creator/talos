import Foundation
import TalosDesktopCore

/// The deaf-thread alarm on the Mac (`DeafWatch`): a thread's pane shows something Talos does not type into, so its messages, scheduled
/// runs and card taps go to Main. Every tick the pane is read for each worker (`advance`); a screen the typing guard would refuse for
/// its own sake, held for `options.deafAfter.notice` seconds, is flagged (`deaf-threads.json`); held for `.needsYou` seconds it shows as
/// Needs you (the phone and the thread list read `waitingOn`). The WORDS wait for an owner message that has itself waited
/// `options.deafOwnerWait` seconds unread (`ownerMessageStuck`, from the bridge's `owner-waiting.json`): then one plain line in the thread, the owner's alert and the Mac's banner and menu line at Needs you,
/// and, when it clears, one line that typing works again and what Main handled meanwhile (the bridge's `main-handled.json`). Most such
/// screens clear by themselves with no message waiting, and a line then is a false alarm. The pane is read whether or not anything wants
/// to type: a thread that only gets scheduled runs is as deaf as one that gets messages. `deaf-threads.json` carries it to `talos-app doctor`, the Health page and `workers.status`.
struct DeafState {
  var watch = DeafWatch()
  /// The notice that the thread cannot be typed into, and the line after it clears (sent once each, a clear failure retried).
  var note = WorkerManager.NoticeState()
  var back = WorkerManager.NoticeState()
  /// When the run that ended began (wall clock): the "can message again" line is worked out from it when it is posted, so its counts are
  /// the latest (a restart or park does not lose it).
  var backSince: Double?
  /// The guard's reason for the last key it refused for this pane (`guardRead`).
  var lastWhy: String?
  /// When (awake clock) the guard last refused a key for the screen's own sake: a plain screen read that looks fine does not end the run
  /// within `refusalWins` of it (the guard reads the colours, the screen read does not).
  var lastRefusalAwake: Double?
  /// This run's notice was held back by the debounce (a thread that flaps is told once in `noticeDebounce`): so its clearing is not told either.
  var silent = false
  /// This run's line went to the thread, or is on its way: only then is its clearing told. Not one whose posts all clearly failed.
  var told: Bool { note.inFlight || (note.sent && note.attempts < 3) }
  /// This run's event for the Mac's own banner and menu line went out (`applyDeafSteps`). Cleared when the run ends.
  var shown = false
  /// The owner's alert for this run (`sendDeafAlert`): posted, or on its way. Cleared when the run ends or a post clearly failed.
  var alerted = false
  /// After a clear failure: not before this (awake clock), so a failing post is not made every look.
  var alertRetryAt: Double = 0
  /// Clear failures of this run's alert; after `deafAlertTries` the Mac stops (and says so in the log).
  var alertFailures = 0
}

extension WorkerManager {
  /// One look at the worker's pane. A pane that repaints (a sub-agent's row ticking) is still a pane that cannot be typed into, so
  /// "a turn is running" does not stop the look: only a screen with no input box is let go while one runs (a turn can hide the box).
  func noteDeafScreen(_ id: String, rows: [String], busy: Bool) {
    guard let r = rt[id] else { return }
    defer { tellDeafBack(id) }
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
      // a turn can hide the box: a screen with no box is let go while one runs
      if busy, why == "no_input_box" { return }
      // the owner's own typing in an attached window is the owner's, not a screen Talos does not know
      if ownerIsTyping(id) { return }
      deafLook(id, deaf: true)
    }
  }

  /// One look, from the screen read or from a key the guard refused for the screen's own sake: what became due is told or flagged.
  func deafLook(_ id: String, deaf: Bool) {
    guard var w = rt[id]?.deaf.watch else { return }
    w.noticeAfter = options.deafAfter.notice
    w.needsYouAfter = options.deafAfter.needsYou
    w.recoverAfter = options.deafAfter.recover
    let steps = w.observe(deaf: deaf, awake: awake(), wall: now())
    rt[id]?.deaf.watch = w
    applyDeafSteps(id, steps)
  }

  /// How long a refused key outweighs a screen read that looks fine (seconds).
  static let refusalWins: Double = 5

  /// What became due on the watch: told, flagged or recovered.
  func applyDeafSteps(_ id: String, _ steps: [DeafWatch.Step]) {
    for step in steps {
      switch step {
      case .notice:
        audit("deaf_thread thread=\(id) step=notice")
        rt[id]?.deaf.silent = noticeSuppressed(id, kind: WorkerNotice.refusedKind, at: now())
        forgetNoticeRecord(id, kind: WorkerNotice.deafBackKind)  // this run's recovery is told (when its notice was)
      case .needsYou:
        audit("deaf_thread thread=\(id) step=needs_you")
        dirty = true  // `needs_you` reaches workers.json (Runtime.persisted), from when the refusals began
        publish()
        sendDeafAlert(id)
      case .recovered(let sinceWall):
        audit("deaf_thread thread=\(id) step=recovered")
        recoverDeaf(id, sinceWall: sinceWall)
      }
    }
    // the Mac's banner and its menu line are words too: once a run, and only when an owner message is stuck, asked again at every look
    if rt[id]?.deaf.watch.needsYou == true, rt[id]?.deaf.shown != true, ownerMessageStuck(id) {
      rt[id]?.deaf.shown = true
      publish()  // what a reader of the event asks for is already there
      emit(.needsYou(thread: id, prompt: WorkerNotice.refusedKind))
    }
    // the owner's alert too is tried again after a clear failure, as long as the run lasts
    if rt[id]?.deaf.watch.needsYou == true, rt[id]?.deaf.alerted != true, (rt[id]?.deaf.alertFailures ?? 0) < Self.deafAlertTries,
      awake() >= (rt[id]?.deaf.alertRetryAt ?? 0)
    { sendDeafAlert(id) }
    // told once, and only when an owner message is stuck behind the screen; a post that clearly failed is tried again on a later look. A
    // run whose notice the debounce held back is not silent for its whole length: once the window has passed it is told (it was never marked sent)
    if rt[id]?.deaf.watch.noticed == true {
      if rt[id]?.deaf.silent == true, !noticeSuppressed(id, kind: WorkerNotice.refusedKind, at: now()) { rt[id]?.deaf.silent = false }
      if let d = rt[id]?.deaf, !d.silent, !d.note.sent, !d.note.inFlight, awake() >= d.note.retryAt, ownerMessageStuck(id) {
        sendNotice(id, \.deaf.note, kind: WorkerNotice.refusedKind, text: WorkerNotice.deafLine(name: threadName(id), id: id))
      }
    }
  }

  /// A message of the owner's own has waited `deafOwnerWait` for this thread and is still unread, as the bridge says it now. Asked right
  /// before the words go: what this app is owed or has typed does not say whether the session has read the message.
  func ownerMessageStuck(_ id: String) -> Bool {
    Self.ownerMessageStuck(id, talosHome: options.talosHome, now: now(), wait: options.deafOwnerWait)
  }

  static func ownerMessageStuck(_ id: String, talosHome: String, now: Double, wait: Double) -> Bool {
    OwnerWaiting.read(talosHome: talosHome, thread: id, now: now).stuck(now: now, wait: wait)
  }

  /// The alert for the owner, once per run and only while a message of theirs is stuck (`ownerMessageStuck`), when the run reaches Needs you
  /// (5 minutes of refusals, whatever the row says): a post on the thread he reads (the default one, as the frozen-file line), not in the stuck thread alone, whose quiet line after one minute went
  /// unseen for three hours (#2105). A clear failure gives it back, to be tried again on a later look, at most `deafAlertTries` times.
  /// Posts tried for one run's alert before the Mac gives up on it (the owner still has Needs you in the app, and the log says it stopped).
  static let deafAlertTries = 3

  func sendDeafAlert(_ id: String) {
    guard let post = postAlert, rt[id]?.deaf.alerted != true, (rt[id]?.deaf.alertFailures ?? 0) < Self.deafAlertTries else { return }
    guard ownerMessageStuck(id) else { return }  // asked again at every look while the run lasts (`applyDeafSteps`)
    rt[id]?.deaf.alerted = true
    // the thread the Mac's other owner lines go to: the chosen notify thread, else the app's default one (`alertThread`, asked off this queue)
    let fallback = lastSettings?.defaultThread ?? "general"
    let ask = alertThread
    let elapsed = rt[id]?.deaf.watch.sinceWall.map { max(0, now() - $0) } ?? 0
    let text = WorkerNotice.deafAlertLine(name: threadName(id), id: id, seconds: elapsed)
    audit("deaf_thread thread=\(id) step=alert")
    let (home, wait, clock) = (options.talosHome, options.deafOwnerWait, now)
    Thread.detachNewThread { [weak self] in
      let target = ask?() ?? fallback
      // asking took time, and the session may have read the message meanwhile: nothing is posted, and it is no failed post
      guard Self.ownerMessageStuck(id, talosHome: home, now: clock(), wait: wait) else {
        self?.queue.async { self?.rt[id]?.deaf.alerted = false }
        return
      }
      let outcome = post(target, text)
      self?.queue.async {
        guard let self else { return }
        self.audit("deaf_alert thread=\(id) to=\(target) outcome=\(outcome)")
        if outcome == .failed {
          self.rt[id]?.deaf.alerted = false
          self.rt[id]?.deaf.alertFailures += 1
          self.rt[id]?.deaf.alertRetryAt = self.awake() + self.options.deafAlertRetry
          if (self.rt[id]?.deaf.alertFailures ?? 0) >= Self.deafAlertTries {
            self.audit("deaf_alert thread=\(id) step=gave_up tries=\(Self.deafAlertTries)")
          }
        }
      }
    }
  }

  /// A key meant for this pane was refused: its reason is kept, and for the screen's own sake it is counted (per hour, for the doctor and
  /// the Health page).
  func countDeafRefusal(_ id: String, why: String) {
    rt[id]?.deaf.lastWhy = why
    guard DeafWatch.isDeaf(why: why) else { return }
    rt[id]?.deaf.lastRefusalAwake = awake()
    rt[id]?.deaf.watch.countRefusal(wall: now())
  }

  /// A refused pointer is a look too, whatever the pane is doing (`noteHeldPointer(.refused)`).
  func noteRefusedPointer(_ id: String) {
    guard DeafWatch.isDeaf(why: rt[id]?.deaf.lastWhy) else { return }
    deafLook(id, deaf: true)
    // a pointer refused tick after tick is told and flagged at once (`DeafWatch.pointerRefused`), whatever the screen reads say
    guard var w = rt[id]?.deaf.watch else { return }
    w.pointerTries = options.deafPointerTries
    let steps = w.pointerRefused(wall: now())
    rt[id]?.deaf.watch = w
    applyDeafSteps(id, steps)
  }

  /// A thread that was running deaf when its pane went away (a restart, a park, an exit): its run ends here and its recovery is said when
  /// the next pane is up, as one that cleared on its own is (`resetHolds`).
  func endDeafRun(_ id: String) {
    guard rt[id]?.deaf.watch.noticed == true, let since = rt[id]?.deaf.watch.sinceWall else { return }
    recoverDeaf(id, sinceWall: since)
  }

  /// The runs the last copy of the app left (`deaf-threads.json`), read once, before this copy writes the file: from then on it is this
  /// copy's, and its next write says what is so now, "none" included.
  func takeSavedDeafRuns() -> [String: Double] {
    let saved = DeafThreadsFile.runs(DeafThreadsFile.read(talosHome: options.talosHome), now: now())
    if !saved.isEmpty { deafFile = (0, "from the last copy") }
    return saved
  }

  /// A flagged thread is found again after a relaunch, so the flag the bridge routes by never drops out: its run goes on from when it began
  /// (`savedSince`, for a pane that may still be there), else from when the thread was told. Whether it was told is the open notice record's
  /// to say, apart from that: a told thread is not told a second time, one that was not still can be.
  func restoreDeaf(_ id: String, savedSince: Double?) {
    let rec = readNotices(id)[WorkerNotice.refusedKind].flatMap { $0.open ? $0 : nil }
    guard let since = savedSince ?? rec?.at else { return }
    rt[id]?.deaf.watch.restore(sinceWall: since, wall: now())
    if rec != nil {
      rt[id]?.deaf.note.sent = true
    } else {
      rt[id]?.deaf.silent = noticeSuppressed(id, kind: WorkerNotice.refusedKind, at: now())
    }
  }

  /// Typing works again after the thread was told: the record is CLOSED, not forgotten, so a thread that flaps is told once in
  /// `noticeDebounce` (Needs you and the doctor stay live meanwhile), and the line that says what Main handled while it could not be
  /// reached is worked out now. A run whose line never went (the debounce, or no owner message waited) says nothing about clearing either.
  private func recoverDeaf(_ id: String, sinceWall: Double) {
    let told = rt[id]?.deaf.told == true
    closeNoticeRecord(id, kind: WorkerNotice.refusedKind)
    rt[id]?.deaf.note.reset()
    rt[id]?.deaf.shown = false
    rt[id]?.deaf.alerted = false
    rt[id]?.deaf.alertFailures = 0
    dirty = true
    rt[id]?.deaf.silent = false
    guard told else { return }
    rt[id]?.deaf.backSince = sinceWall
    rt[id]?.deaf.back.reset()
  }

  /// Only while the pane reads fine now: a restart into another deaf screen must not say typing is back. The line is worked out now, from
  /// what Main has handled since the run began (a little before its first refusal: a message routed just then reached Main only at its deadline).
  private func tellDeafBack(_ id: String) {
    guard let since = rt[id]?.deaf.backSince, rt[id]?.deaf.watch.sinceWall == nil else { return }
    let handled = MainHandledCounts.read(
      FileManager.default.contents(atPath: options.talosHome + "/" + "main-handled.json"), thread: id, sinceMs: (since - 120) * 1000)
    sendNotice(
      id, \.deaf.back, kind: WorkerNotice.deafBackKind, text: WorkerNotice.deafBackLine(name: threadName(id), id: id, handled: handled))
    if rt[id]?.deaf.back.sent == true { rt[id]?.deaf.backSince = nil }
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
