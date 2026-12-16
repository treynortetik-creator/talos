import Foundation
import TalosDesktopCore

/// What an Update now knows about the thread agents: when it was pressed (awake), whether "Update now anyway" was pressed, and the
/// thread ids the last look named as busy (they get their turn sent again after the restart). `listFailed`: the list could not be saved.
struct ForcedThreads {
  var pressedAt: Double?
  var skip = false
  var listFailed = false
  var busy: [String] = []
  init(pressedAt: Double? = nil) { self.pressedAt = pressedAt }
}

/// The automatic path's view of Main's draft: its fingerprint and since when (awake) it has been the same (any change resets it), whether the
/// reason was logged, and whether the last look let the update go past it (a copy is saved right before the swap).
struct DraftWatch {
  var track: (fp: String, at: Double)?
  var said = false
  var overridden = false
}

/// The looks of an Update now while it waits (split from AutoUpdater.swift to keep that file under its size limit).
extension AutoUpdater {
  /// A look of the forced timer; it stops itself once the update is no longer forced (done, gave up, or postponed).
  func forcedTimerTick() {
    guard forced else {
      forcedTimer?.cancel()
      forcedTimer = nil
      return
    }
    tickLocked()
  }

  /// One look of a forced update while it waits (nothing has moved): a turn, a draft or background work, or a message of the owner's since
  /// the last look, is not quiet. `quietLooks` quiet looks in a row, then the prepare. 2 hours after the press it gives up.
  func forcedLook(_ ready: Ready, now: Double) {
    // the owner's ask overrides unsent text in Main's box (it is saved before the swap and put back); a turn, background work, a
    // key just pressed or a message still hold it. The automatic path never comes here, so it keeps waiting on a draft.
    let raw = hooks.look()
    let split = forcedSplit(raw, now: now)
    let why = split.hold
    let plan = raw.contains(UpdateWaitReason.mainDraft.logToken) ? hooks.draftPlan() : .none
    let ownerNow = hooks.ownerActivity()
    var quiet = why.isEmpty
    if let ownerNow, ownerNow != forcedOwner {
      quiet = false
      forcedOwner = ownerNow
    }
    switch forcedWait.look(quiet: quiet, now: now, cap: options.quietCap) {  // Update now keeps its hard 2 hours: a turn that keeps bouncing it must end the wait
    case .go:
      prepare(ready, owner: ownerNow)
    case .wait:
      let said = why.joined(separator: "; ") + "|" + (ownerNow != forcedOwner ? "owner" : "") + "|\(plan)"
      if said != forcedWhySaid {
        forcedWhySaid = said
        let logged = why.isEmpty ? UpdateWaitReason.quietLooks.logToken : why.joined(separator: "; ")
        audit("update_now_waiting", ["version": ready.manifest.version, "why": logged, "draft": "\(plan)"])
      }
      // only thread agents left (Main is quiet): the wait is said as theirs, with the button that skips it; Main's own turn has none
      var threads: UpdateStatus.ThreadWait?
      if !split.threads.isEmpty, why.allSatisfy({ UpdateWaitReason(logToken: $0).isThread }) {
        let theirs = split.threads.map(UpdateWaitReason.init(logToken:))
        let names = theirs.compactMap(\.threadId).map(hooks.threadName)
        threads = UpdateStatus.ThreadWait(names: names, background: names.isEmpty && theirs.contains(where: \.isThreadBackground))
      }
      setStatus(.waitingForTurn(version: ready.manifest.version, why: threads == nil ? why : [], draft: plan, threads: threads))
    case .gaveUp:
      audit("gave_up_waiting", ["version": ready.manifest.version, "why": "Update now: " + (why.isEmpty ? UpdateWaitReason.notQuiet.logToken : why.joined(separator: "; "))])
      forced = false
      fail(AutoUpdate.busyLine(ready.manifest.version, old: options.appVersion ?? "this version"))
      phase = .waiting(ready, QuietWait(since: ready.readyAt), notBefore: now + options.postponeFor)
    }
  }

  /// A look's reasons, split for an Update now: `hold` is what still holds it (Main's reasons, and the thread agents' until the owner
  /// pressed Update now anyway; the 2-hour limit of the whole wait applies to both), `threads` the thread agents' reasons that hold it now. Main's draft never holds it.
  func forcedSplit(_ raw: [String], now: Double) -> (hold: [String], threads: [String]) {
    let all = raw.filter { $0 != UpdateWaitReason.mainDraft.logToken }
    let theirs = all.filter { UpdateWaitReason(logToken: $0).isThread }
    let main = all.filter { !UpdateWaitReason(logToken: $0).isThread }
    forcedThreads.busy = theirs.compactMap { UpdateWaitReason(logToken: $0).threadId }
    return forcedThreads.skip ? (main, []) : (main + theirs, theirs)
  }

  /// The automatic path on a draft: it still waits, until the text has been the same for `draftStaleAfter` (successive looks at the
  /// box; any change, or a box that cannot be read, starts the count again). Then the draft stops holding it, and a copy is saved right
  /// before the swap (`draftWatch.overridden`). Any other reason still holds it.
  func autoDraftFilter(_ why: [String], now: Double) -> [String] {
    draftWatch.overridden = false
    guard why.contains(UpdateWaitReason.mainDraft.logToken) else {
      draftWatch.track = nil
      draftWatch.said = false
      return why
    }
    guard let fp = hooks.draftFingerprint() else {
      draftWatch.track = nil
      return why
    }
    guard let t = draftWatch.track, t.fp == fp else {
      draftWatch.track = (fp, now)
      draftWatch.said = false
      return why
    }
    guard now - t.at >= options.draftStaleAfter else { return why }
    // the copy must be whole, and that is known HERE, before anything moves or is announced: a box that cannot be read, or shows only part
    // of the text, never lets the update go past it (else it would post its notice, install, and be undone every time)
    if hooks.draftPartial() {
      if !draftWatch.said {
        draftWatch.said = true
        audit("draft_not_kept", ["why": UpdateWaitReason.draftPartialOrUnreadable.logToken])
      }
      return why
    }
    if !draftWatch.said {
      draftWatch.said = true
      audit("draft_unchanged", ["why": UpdateWaitReason.draftUnchanged.logToken])
    }
    draftWatch.overridden = true
    return why.filter { $0 != UpdateWaitReason.mainDraft.logToken }
  }

  /// How long the automatic path waits for quiet. While only a draft in Main's box blocks it, the cap is stretched so the draft's own
  /// 2 hours (counted from its first look) plus the quiet looks fit inside it; any other blocker keeps the plain cap.
  /// Two more rules, so a release never gives up at the moment the machine is quiet: a look that is quiet is never past the cap (it is
  /// the start of the quiet looks, and they get to finish), and a postponement (`notBefore`) stretches the cap to its end plus the time
  /// the quiet looks need. The 2 hours count from when the release was ready, a postponement included.
  func autoWaitCap(_ raw: [String], since: Double?, notBefore: Double, quiet: Bool) -> Double {
    if quiet { return .infinity }
    let looks = Double(AutoUpdate.quietLooks + 1) * options.quietPoll
    var cap = options.quietCap
    if let since { cap = max(cap, notBefore - since + looks) }
    guard !raw.isEmpty, raw.allSatisfy({ $0 == UpdateWaitReason.mainDraft.logToken }), let t = draftWatch.track, let since else { return cap }
    return max(cap, t.at - since + options.draftStaleAfter + looks)
  }

  /// Right before the swap: Update now, or an automatic update that went past a draft unchanged for 2 hours, saves the signed copy (and
  /// an Update now names the thread agents it did not wait for). False: the automatic path may not go, because the copy could not be
  /// kept whole (it failed, or the screen shows only part of the text); the draft is the owner's and is never lost silently there.
  func keepBeforeSwap(_ ready: Ready) -> Bool {
    guard forced || draftWatch.overridden else { return true }
    if !forced, draftWatch.overridden, hooks.draftPartial() {
      audit("draft_not_kept", ["why": UpdateWaitReason.draftPartial.logToken, "version": ready.manifest.version])
      return false
    }
    // the list of the threads this cuts off comes first: if it cannot be saved nothing else has been done, and the update stops
    if forced, !writeInterruptedMarker(ready.manifest.version, commit: ready.manifest.gitSha) {
      forcedThreads.listFailed = true
      return false
    }
    // saved as late as possible, so what the owner typed up to now is what comes back
    let kept = hooks.keepDraft(ready.manifest.version)
    audit("draft", ["result": "\(kept)"])
    if kept == .cannotKeep {
      if !forced {
        audit("draft_not_kept", ["why": UpdateWaitReason.draftCannotKeep.logToken, "version": ready.manifest.version])
        return false
      }
      hooks.post(AutoUpdate.draftLostLine)
    }
    return true
  }

  /// Like a postponement, but its own wait starts now: the draft is already old enough, so the next window tries the copy again.
  func postponeForDraftCopy(_ ready: Ready) {
    if forcedThreads.listFailed {  // not a draft: the list of interrupted threads could not be saved, so nothing went ahead
      forcedThreads.listFailed = false
      audit("postponed", ["version": ready.manifest.version, "why": UpdateWaitReason.interruptedListNotSaved.logToken])
      forced = false
      fail(AutoUpdate.interruptedListLine(ready.manifest.version, old: options.appVersion ?? "this version"))
      phase = .waiting(ready, QuietWait(since: hooks.awake()), notBefore: hooks.awake() + options.postponeFor)
      return
    }
    audit("postponed", ["version": ready.manifest.version, "why": UpdateWaitReason.draftCopyNotKept.logToken])
    phase = .waiting(ready, QuietWait(since: hooks.awake()), notBefore: hooks.awake() + options.postponeFor)
  }

  /// "Update now anyway": the thread agents' wait is skipped. Main's running turn is not: it still holds the update.
  public func skipThreadWait() {
    queue.async {
      guard self.forced, case .waiting = self.phase, !self.forcedThreads.skip else { return }
      self.forcedThreads.skip = true
      self.audit("update_now_anyway", [:])
      self.tickLocked()
    }
  }

  /// Right before the swap: the threads that were still busy are named for the bridge (`update-interrupted.json` in the Talos home), which
  /// sends a turn the update cut off once more (apps/bridge/src/router/update-resend.ts). No busy thread: no file, so a list left by an
  /// earlier update never applies to this one.
  /// False: the list could not be written (or an old one could not be removed), and the update must not go ahead.
  func writeInterruptedMarker(_ version: String, commit: String) -> Bool {
    // inside the updater's own folder (0700), as a 0600 file: the bridge accepts it from nowhere else
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir)
    let path = dir + "/update-interrupted.json"
    let ids = Array(Set(forcedThreads.busy)).sorted()
    guard !ids.isEmpty else {
      try? FileManager.default.removeItem(atPath: path)
      return !FileManager.default.fileExists(atPath: path)  // an old list left behind would be read as this update's
    }
    // bound to the release's commit (what the bridge runs), not to the version name
    let o: [String: Any] = ["v": 1, "at": ISOTime.string(hooks.wall()), "version": version, "commit": commit, "threads": ids]
    guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return false }
    do {
      try AtomicFile.write(d, to: path, mode: 0o600)
      audit("update_interrupted", ["threads": ids.joined(separator: ",")])
      return true
    } catch {
      audit("update_interrupted", ["result": "not_written"])  // the update stops here: cutting threads off with no list would lose their messages
      return false
    }
  }

  /// The automatic wait for quiet ended at its cap: the log says so, the download goes, the window stops offering it. A version held this
  /// many times in a row (the next cycle fetches it again and waits again) is told to the owner once, with what held it (#1588).
  func gaveUpWaiting(_ ready: Ready, why: [String]) {
    let version = ready.manifest.version
    audit("gave_up_waiting", ["version": version, "why": why.isEmpty ? UpdateWaitReason.notQuiet.logToken : why.joined(separator: "; ")])
    draftWatch = DraftWatch()
    dropDownload(ready)
    // the download is gone, so the window must stop offering to install it (a failure line already shown stays)
    if status.pendingVersion != nil { setStatus(.idle) }
    let count = (gaveUpRun?.version == version ? gaveUpRun?.count ?? 0 : 0) + 1
    gaveUpRun = (version, count)
    guard count == AutoUpdate.heldTellAfter else { return }
    audit("held_told", ["version": version, "times": String(count)])
    let thread = why.lazy.compactMap { UpdateWaitReason(logToken: $0).threadId }.first.map(hooks.threadName)
    hooks.post(AutoUpdate.heldLine(version, clause: UpdateWaitReason.words(for: why).clause, thread: thread))
  }
}
