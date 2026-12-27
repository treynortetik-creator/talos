import Foundation
import TalosDesktopCore

/// One launch catch-up in flight (#1458): the app was put in place by hand (a zip), so its bundled release commit is not what the agent's
/// checkout is on. The checkout is moved to the app's commit by the updater's own `--prepare`, Main (or the SDK helper) restarts onto it,
/// and the same proof the updater asks of a new app decides whether it took; without it the checkout goes back (`--restore`).
struct CatchupRun {
  var checkout: String
  var head: String
  var commit: String
  /// Where the checkout was (a branch or a commit): the way back.
  var ref: String
  var key: String
  var wait: QuietWait
  var owner: String?
  /// A back-off retry's own, short limit for its wait (nil: the normal cap). Such a run is never counted.
  var cap: Double?
  /// The owner pressed Finish update: an agent that does not run no longer holds it (`ownerSkipsHealth`).
  var byOwner = false
  /// The owner pressed and the agent was down right before the move: a proof that never comes is then not counted as a try.
  var agentWasDown = false
  /// Since when (awake) only an agent that does not run has held the wait, and whether Finish update was offered for it.
  var sickSince: Double?
  var offered = false
  /// The checkout is moved and the restarts are being asked for; `since` is the wall time it was (what the proofs must start after).
  var proving = false
  var since = 0.0
  /// The awake time the next acceptance or the proof must be in by; counted from the last restart that was accepted, not from the move.
  var deadline = 0.0
  var mainDone = false
  var helperDone = false
  /// No Main runs (`.notNeeded`): there is no bridge to prove, only the helper.
  var noMain = false
  /// Setup had never finished and no Main was up right before the move (`AutoUpdate.Pending.setup_unfinished`, kept in the record too).
  var setupUnfinished = false
  /// A run that a quit or a crash cut off: the checkout is already on the commit, so the wait is followed by the restarts, not by a move.
  var resumed = false
  /// The code folder is a download without git (AutoUpdaterCatchupArchive.swift). `tree`: the app's own code is unpacked beside it.
  var archive = false
  var tree: String?
  /// Why the last look was not quiet (`AutoUpdater.catchupReasons`: fixed words and thread ids only, never pane text); empty: it was quiet.
  var lastWhy: [String] = []
  /// When (awake) `catchup_waiting` was last logged: once a minute at most.
  var waitLoggedAt: Double?
  /// #2115 (AutoUpdaterMemory.swift): the next step of freeing memory, and that the run goes in although memory is short.
  var memoryStep = 0
  var memoryGo = false
}

extension AutoUpdater.Hooks {
  /// The two looks of one reading `read(staleHoldAfter)`: the ordinary update's never lets a stale hold fall through (nil), the launch
  /// catch-up's does after `AutoUpdate.catchupStaleHold` (#1484). The app's wiring takes both from here.
  public static func looks(_ read: @escaping @Sendable (Double?) -> [String]) -> (look: @Sendable () -> [String], catchup: @Sendable () -> [String]) {
    ({ read(nil) }, { read(AutoUpdate.catchupStaleHold) })
  }
}

extension AutoUpdater {
  var catchupPath: String { dir + "/catchup.json" }
  var catchupRestorePath: String { dir + "/catchup-restore.json" }
  /// Written BEFORE `--prepare` moves the checkout, removed when the run ends (done, or rolled back): one left behind is a run that a quit or a
  /// crash cut off, and the next launch finishes it or puts it right (`catchupResume`).
  var catchupPendingPath: String { dir + "/catchup-pending.json" }

  /// `moved`: a download is wholly in place (a cut before that is put back, `archiveCatchupMend`).
  func catchupWritePending(_ run: CatchupRun, moved: Bool = false) -> Bool {
    var o: [String: String] = [
      "commit": run.commit, "old_head": run.head, "ref": run.ref, "key": run.key, "mode": hooks.sdkMainUp() ? "sdk" : "cli",
      "at": ISOTime.string(hooks.wall()),
    ]
    if run.archive { o["checkout"] = run.checkout }  // named: a cut between two renames leaves no folder to find it by
    if moved { o["moved"] = "1" }
    if run.setupUnfinished { o["setup_unfinished"] = "1" }
    guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return false }
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return (try? AtomicFile.write(d, to: catchupPendingPath, mode: 0o600)) != nil
  }

  func catchupPendingRecord() -> [String: String]? {
    guard let d = FileManager.default.contents(atPath: catchupPendingPath), d.count < 4096 else { return nil }
    return (try? JSONSerialization.jsonObject(with: d)) as? [String: String]
  }

  /// The run that `catchup-pending.json` names, nil when there is none or it cannot be read.
  private func catchupCutOff(_ co: String) -> CatchupRun? {
    guard let p = catchupPendingRecord(),
      let commit = p["commit"], let old = p["old_head"], let ref = p["ref"], let key = p["key"], Self.isCommit(commit), Self.isCommit(old)
    else { return nil }
    var run = CatchupRun(
      checkout: co, head: old, commit: commit, ref: ref, key: key, wait: QuietWait(since: hooks.awake()), owner: hooks.ownerActivity())
    run.resumed = true
    run.archive = p["checkout"] != nil
    run.setupUnfinished = p["setup_unfinished"] != nil
    run.since = ISOTime.parse(p["at"] ?? "") ?? hooks.wall()  // a restart the cut-off run did get to counts as proof; an older start does not
    return run
  }

  /// A run cut off while git moved the files, on its way there or back, is put back first (`--restore`), whatever the settings and the tries
  /// say; the normal look follows on the old commit. False: it could not be, so the record stays for the next launch and this look is over.
  private func catchupUnmix(_ co: String, version: String) -> Bool {
    guard let run = catchupCutOff(co), leftMixed(co, old: run.head, commit: run.commit) else { return true }
    guard catchupRestore(run) else {
      let line = AutoUpdate.notPutBackLine(version)
      fail(line, why: .stopped)
      sayOnce("catchup|unmix|" + run.key, line)
      return false
    }
    catchupClearPending()  // back on the old commit: a file changed from here on is somebody's own
    return true
  }

  func catchupClearPending() { try? FileManager.default.removeItem(atPath: catchupPendingPath) }

  /// A run that was cut off, by what the checkout is on now: the new commit (the move happened: restart and prove, as a live run does), the
  /// old head (it never moved: the record goes and the normal look follows), anything else (somebody moved it: the record goes, said once).
  /// True when this launch's look is over.
  private func catchupResume(co: String, head: String, version: String, on: Bool) -> Bool {
    guard let run = catchupCutOff(co) else {
      if FileManager.default.fileExists(atPath: catchupPendingPath) { audit("catchup_pending_dropped", ["why": "unreadable"]) }
      catchupClearPending()
      return false
    }
    let commit = run.commit, key = run.key
    if head == run.head {
      audit("catchup_pending_dropped", ["why": "never_moved"])
      catchupClearPending()
      return false
    }
    guard head == commit else {
      audit("catchup_pending_dropped", ["why": "checkout_elsewhere", "head": String(head.prefix(12))])
      catchupClearPending()
      let line = AutoUpdate.failedLine(version, why: .checkout, old: "the older agent code")
      fail(line, why: .checkout)
      sayOnce("catchup|interrupted|" + key, line)
      return true
    }
    let tries = catchupTries(key)
    let busyCapped = catchupCurrentRecord(key)?.hasPrefix("gave_up:busy") == true
    guard tries < Self.catchupMaxTries || busyCapped else {
      // at the cap with the checkout left on a commit that was never proved: it will not be tried again, and the owner is told what state it is in
      audit("catchup_pending_dropped", ["why": "gave_up_after_tries"])
      catchupClearPending()
      let line = AutoUpdate.restartByHandLine(
        "Talos couldn't finish bringing your agent's code up to date, and its folder is left on the newer code without it being proved to run, "
          + "so parts of your agent may run older code than others.")
      fail(line)
      sayOnce("catchup|mixed|" + key, line)
      return true
    }
    guard on, !busyCapped else {  // automatic updates are off, or its wait never ended: nothing restarts at once; the owner is offered the step
      if on { catchupBackoff = run; catchupRetryAt = hooks.awake() } else { catchupOffer = run }
      audit("catchup_offered", ["commit": String(commit.prefix(12)), "resumed": "1"])
      setStatus(.finishUpdate(version: version))
      sayOnce("catchup|offer|" + key, AutoUpdate.finishUpdateLine(version))
      return true
    }
    catchupNote(key, "tries:\(tries + 1) resumed")  // a resumed run counts, so a crash that repeats cannot go on for ever
    audit("catchup_resumed", ["commit": String(commit.prefix(12))])
    catchup = run  // the same quiet wait as a live run, then the restarts
    return true
  }

  /// What was tried before, by "<app commit>|<checkout head>". A permanent outcome (done, the checkout ahead, a commit that is no release,
  /// three failures) is a plain word and the pair is never looked at again; a failure that may pass is "tries:<n> <why>" and is tried again
  /// on a later launch (once per launch, `catchupMaxTries` in all).
  private func catchupRecord() -> [String: String] {
    guard let d = FileManager.default.contents(atPath: catchupPath), d.count < 16_384,
      let o = (try? JSONSerialization.jsonObject(with: d)) as? [String: String]
    else { return [:] }
    return o
  }

  static let catchupMaxTries = 3
  /// A busy-capped catch-up (updates on) tries again every launch and after this many seconds, each time for at most the window.
  static let catchupRetryEvery = 3600.0
  static let catchupRetryWindow = 300.0
  /// How long an agent that does not run holds the wait before the owner is offered Finish update (a start takes a while too).
  static let catchupSickFor = 300.0

  /// Starts the back-off's quiet retry when it is due (the updater idle). True: a run began and its first look is to be made.
  func catchupRetryDue(_ now: Double) -> Bool {
    guard case .idle = phase, var b = catchupBackoff, now >= catchupRetryAt else { return false }
    catchupRetryAt = now + Self.catchupRetryEvery
    b.wait = QuietWait(since: now)
    b.owner = hooks.ownerActivity()
    b.cap = Self.catchupRetryWindow
    b.memoryStep = 0
    b.memoryGo = false
    audit("catchup_retry")
    catchup = b
    return true
  }

  /// During the feed check with the back-off offer up: its answers ("up to date", "could not check") are dropped (true), and a newer
  /// release ends the back-off, so the normal update takes over (it moves the checkout too).
  func feedKeepsOffer(_ s: UpdateStatus) -> Bool {
    guard isChecking, catchupBackoff != nil else { return false }
    switch s {
    case .checking, .upToDate, .idle, .couldntCheck, .off, .failed, .finishUpdate: return true
    default:
      catchupBackoff = nil
      return false
    }
  }

  /// How often a waiting catch-up says why (audit), whatever the look rate.
  static let catchupWaitingEvery = 60.0
  /// The most of the reasons a note in catchup.json holds.
  static let catchupNoteReasonMax = 120

  /// A look's reasons as the catch-up writes them down: the look's own tokens, but what an outside text could fill (Main's activity word, the
  /// names of background processes) is replaced by a fixed word, and a thread id is kept only when it is plainly an id. Never pane text.
  static func catchupReasons(_ tokens: [String]) -> [String] {
    var out: [String] = []
    for t in tokens {
      let safe: String
      switch UpdateWaitReason(logToken: t) {
      case .mainActivity: safe = "main active"
      case .backgroundWork: safe = "background work"
      case .threadBackgroundWork: safe = "thread background work"
      case .unrecognized: safe = "other"
      case .thread(let id, _):
        safe = id.unicodeScalars.allSatisfy({ $0.isASCII && ($0.properties.isAlphabetic || $0.properties.numericType != nil || "-_.".unicodeScalars.contains($0)) }) ? t : "thread busy"
      default: safe = t
      }
      if !out.contains(safe) { out.append(safe) }
    }
    return out
  }

  /// The reasons as one capped text ("a; b"), at most `catchupNoteReasonMax` characters: what the note and the audit lines both keep.
  static func catchupReasonText(_ reasons: [String]) -> String {
    let all = reasons.joined(separator: "; ")
    return all.count > catchupNoteReasonMax ? String(all.prefix(catchupNoteReasonMax - 3)) + "..." : all
  }

  /// The reasons as the note keeps them: ": a; b", capped; nothing when there are none.
  static func catchupNoteReasons(_ reasons: [String]) -> String {
    reasons.isEmpty ? "" : ": " + catchupReasonText(reasons)
  }

  private func catchupNote(_ key: String, _ what: String) {
    var r = catchupRecord()
    if r.count > 50 { r = [:] }
    r[key] = what + " " + ISOTime.string(hooks.wall()) + Self.versionStamp(options.appVersion)
    guard let d = try? JSONSerialization.data(withJSONObject: r, options: [.sortedKeys]) else { return }
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try? AtomicFile.write(d, to: catchupPath, mode: 0o600)
  }

  /// The app version a count was made on: a count is never carried to another version (a Mac whose tries were spent on a release with a
  /// bug starts again on the next one). A record with no stamp is an older app's.
  private static func versionStamp(_ v: String?) -> String { " v" + (v ?? "") }

  /// This pair's record, unless a count (tries, or the busy cap) was made on another app version.
  private func catchupCurrentRecord(_ key: String) -> String? {
    guard let rec = catchupRecord()[key] else { return nil }
    if (rec.hasPrefix("tries:") || rec.hasPrefix("gave_up")) && !rec.hasSuffix(Self.versionStamp(options.appVersion)) { return nil }
    return rec
  }

  private func catchupTries(_ key: String) -> Int {
    guard let v = catchupCurrentRecord(key) else { return 0 }
    // anything that is not a count of tries (gave_up, done, head_ahead, skipped) closes the pair: it is at the cap
    guard v.hasPrefix("tries:") else { return Self.catchupMaxTries }
    return Int(v.dropFirst(6).prefix { $0.isNumber }) ?? 0
  }

  /// A failure that may pass (a fetch, the packages, a proof that came late, a wait that ended): counted, and tried again on the next launch
  /// until `catchupMaxTries`; then the pair stops for good and the notice is the last word. The failure is in the window every time and
  /// in the thread once per reason (`line`: other words for it).
  func catchupTransient(
    _ key: String, _ why: AutoUpdate.Failure, line: String? = nil, say: Bool = true, clearPending: Bool = true, beforeMove: Bool = false,
    reasons: [String] = []
  ) {
    if let r = catchup, r.archive { discardNext(r.checkout) }
    // a busy-capped pair stays open for "never quiet" and for a failure before anything moved (a fetch, the script, the checks); a failure
    // after the move (the prepare, the proof, a rollback) is counted like any other and ends the back-off, or it would be run every hour
    if catchupCurrentRecord(key)?.hasPrefix("gave_up:busy") == true, why == .busy || (beforeMove && why != .rollbackFailed) {
      // its record stays (the pair is not closed), and the offer and the retries go on
      audit("catchup_failed", ["why": why.rawValue, "backoff": "1"])
      catchup = nil
      if clearPending { catchupClearPending() }
      guard let line else { return setStatus(.finishUpdate(version: options.appVersion ?? "")) }
      return fail(line)
    }
    catchupBackoff = nil
    let n = catchupTries(key) + 1
    audit("catchup_failed", ["why": why.rawValue, "try": "\(n)"])
    let detail = Self.catchupNoteReasons(reasons)  // "busy: main has a draft": the prefix words stay as every reader has them
    catchupNote(key, n >= Self.catchupMaxTries ? "gave_up:" + why.rawValue + detail : "tries:\(n) " + why.rawValue + detail)
    catchup = nil
    if clearPending { catchupClearPending() }  // the checkout is back; when it could not be put back the record stays, and the next launch settles it
    guard say || n >= Self.catchupMaxTries else { return setStatus(.idle) }
    let words = line ?? AutoUpdate.failedLine(options.appVersion ?? "this version", why: why, old: "the older agent code")
    fail(words, why: why)
    sayOnce("catchup|" + key + "|" + why.rawValue, words)
  }

  static func isCommit(_ s: String?) -> Bool {
    guard let s, s.count == 40 else { return false }
    return s.allSatisfy { $0.isHexDigit && $0.isASCII && !$0.isUppercase }
  }

  /// At launch, once, with the updater idle. Decides whether the checkout is behind this app; only then does a run start (updates on) or
  /// the owner is offered "Finish update" (updates off). Everything that is not a plain "behind" is a log line, except what the owner can fix.
  func catchupBegin(on: Bool) {
    let skip = { (why: String) in self.audit("catchup_skipped", ["why": why]) }
    guard let commit = options.bundledCommit?.lowercased(), Self.isCommit(commit) else { return skip("no_bundled_commit") }
    guard let version = options.appVersion, !AutoUpdate.isTranslocated(options.appPath) else { return skip("no_version_or_translocated") }
    guard archiveCatchupMend(version: version) else { return skip("not_put_back") }
    // the same checkout the updater uses: a recorded or stamped clone Talos manages, never an owner's own code folder
    guard let co = hooks.checkout() else { return skip("no_managed_checkout") }
    let download = Self.route(for: co) != .clone  // no git: AutoUpdaterCatchupArchive.swift
    guard stageScript(for: co) else { return skip("no_script") }
    guard download || catchupUnmix(co, version: version) else { return skip("not_put_back") }
    if let why = download ? archivePreflight(co) : preflight(co) {
      if why == .dirty {  // the owner can fix this one: said once, not only logged
        let line = AutoUpdate.failedLine(version, why: .dirty, old: "the older agent code")
        sayOnce("catchup|dirty|" + commit, line)
      }
      return skip("checkout_" + why.rawValue)
    }
    guard let head = codeHead(co) else { return skip("no_head") }
    if FileManager.default.fileExists(atPath: catchupPendingPath), catchupResume(co: co, head: head, version: version, on: on) { return }
    if head == commit { return skip("same_commit") }
    let key = commit + "|" + head
    // a wait that never ended three times is not a reason to stop: the step is offered to the owner on every launch (`catchupBusyOffer`)
    let busyCapped = catchupCurrentRecord(key)?.hasPrefix("gave_up:busy") == true
    if let rec = catchupCurrentRecord(key), !busyCapped {
      if !rec.hasPrefix("tries:") { return skip(rec.hasPrefix("gave_up") ? "gave_up_after_tries" : "already_tried") }
      if catchupTries(key) >= Self.catchupMaxTries { return skip("gave_up_after_tries") }
    }
    guard download || fetchCommit(co, commit) else {
      if hooks.offline() { return skip("offline") }  // not the app's fault, and not held against the pair
      return catchupTransient(key, .commit, beforeMove: true)
    }
    // only forward: a checkout that is ahead of this app's commit is left to the normal updater (never moved back)
    if download ? !archiveBehind(co) : gitRun(co, ["merge-base", "--is-ancestor", commit, "HEAD"])?.ok == true {
      catchupNote(key, "head_ahead")
      return skip("head_ahead")
    }
    let ref = download ? head : git(co, ["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? head
    var run = CatchupRun(
      checkout: co, head: head, commit: commit, ref: ref, key: key, wait: QuietWait(since: hooks.awake()), owner: hooks.ownerActivity())
    run.archive = download
    guard on, !busyCapped else {  // automatic updates are off, or its wait never ended: the owner is offered the step, and it runs on their press
      if on { catchupBackoff = run; catchupRetryAt = hooks.awake() } else { catchupOffer = run }
      audit("catchup_offered", ["commit": String(commit.prefix(12)), "head": String(head.prefix(12))])
      setStatus(.finishUpdate(version: version))
      return sayOnce("catchup|offer|" + key, AutoUpdate.finishUpdateLine(version))
    }
    audit("catchup_waiting", ["commit": String(commit.prefix(12)), "head": String(head.prefix(12))])
    catchup = run
    if download { setStatus(.finishUpdate(version: version)) }  // while it waits the window says what is old, with the button
  }

  /// The window's Finish update: the same run, with the owner's yes.
  public func finishCatchup() {
    queue.async {
      if self.catchup?.proving == true { return }  // it is going in already
      let waiting = self.catchup
      guard var run = self.catchupOffer ?? self.catchupBackoff ?? waiting ?? self.archiveCatchupRun() else {
        self.setStatus(.preparing(version: self.options.appVersion ?? ""))  // the window shows this already: it must not stay
        return self.setStatus(.idle)
      }
      self.catchupOffer = nil
      run.byOwner = true
      run.cap = nil  // the owner's press waits the full time, and a wait that never ends is counted as before
      self.setStatus(.preparing(version: self.options.appVersion ?? ""))  // so that the offer coming back is a change the window shows
      run.wait = QuietWait(since: self.hooks.awake())
      run.owner = self.hooks.ownerActivity()
      self.audit("catchup_finish_pressed")
      self.catchup = run
      self.tickLocked()
    }
  }

  /// One look of a run: the quiet rule of the automatic update (quiet looks in a row, no message of the owner's, this app healthy, Main
  /// able to restart), then the move, then the restarts (Main, and the launchd helper that runs the thread sessions) and their proofs.
  func catchupStep(_ now: Double) {
    guard var run = catchup else { return }
    guard run.proving else {
      var why = Self.catchupReasons((hooks.catchupLook ?? hooks.look)())
      let ownerNow = hooks.ownerActivity()
      if ownerNow != run.owner {
        why.append(UpdateWaitReason.ownerWrote.logToken)
        run.owner = ownerNow
      } else if why.isEmpty, !skipsMainGates {  // only a quiet look asks the app's own questions; none when setup never finished and no Main is up (#1872)
        let pressed = ownerSkipsHealth(run.byOwner)
        if !(pressed || hooks.healthy() || hooks.sdkMainUp()) { why.append(UpdateWaitReason.appNotHealthy.logToken) }
        if !(pressed && !hooks.mainIsUp()), !hooks.mainCanRestart() { why.append(UpdateWaitReason.mainWouldNotRestart.logToken) }
        run.sickSince = why.first == UpdateWaitReason.appNotHealthy.logToken ? run.sickSince ?? now : nil
      }
      if why.isEmpty, !catchupMemoryAllows(&run) { why.append(UpdateWaitReason.memoryLow.logToken) }
      let quiet = why.isEmpty
      run.lastWhy = why
      if !quiet, run.waitLoggedAt.map({ now - $0 >= Self.catchupWaitingEvery }) ?? true {
        run.waitLoggedAt = now
        audit("catchup_waiting", ["why": Self.catchupReasonText(why)])
      }
      switch run.wait.look(quiet: quiet, now: now, cap: run.cap ?? options.quietCap) {
      case .go:
        run.agentWasDown = agentDownAtPress(run.byOwner)
        run.setupUnfinished = (!run.resumed || run.setupUnfinished) && skipsMainGates
        guard run.resumed else {
          if !run.byOwner { sayMemoryGoesOn(options.appVersion ?? "", anyway: run.memoryGo) }
          return catchupMove(run, now: now)
        }
        run.proving = true  // already moved: only the restarts and their proof are left
        run.deadline = now + options.healthWait
        catchup = run
        setStatus(.restarting(version: options.appVersion ?? ""))
        catchupStep(now)
      case .wait:
        // the newer code may be what gets the agent running again: the owner can go ahead without it
        if !run.byOwner, !run.offered, let sick = run.sickSince, now - sick >= Self.catchupSickFor {
          run.offered = true
          audit("catchup_offered", ["why": UpdateWaitReason.appNotHealthy.logToken])
          setStatus(.finishUpdate(version: options.appVersion ?? ""))
          sayOnce("catchup|offer|" + run.key, AutoUpdate.finishUpdateLine(options.appVersion ?? ""))
        }
        catchup = run
        if run.byOwner, !quiet { setStatus(.finishWaiting(version: options.appVersion ?? "", why: why)) }  // never "Getting ready" while it only waits
      case .gaveUp:
        audit("gave_up_waiting", ["for": "catchup", "why": Self.catchupReasonText(run.lastWhy)])
        browserBack()
        if run.cap != nil {  // a back-off retry: never counted, the offer stays and the next retry comes later
          catchup = nil
          return setStatus(.finishUpdate(version: options.appVersion ?? ""))
        }
        guard run.offered || catchupTries(run.key) + 1 >= Self.catchupMaxTries else {
          return catchupTransient(run.key, .busy, say: false, reasons: run.lastWhy)  // counted
        }
        // the third wait that never ended: not silence, but the owner's Finish update, on this launch and every later one
        audit("catchup_failed", ["why": AutoUpdate.Failure.busy.rawValue, "try": "\(Self.catchupMaxTries)"])
        catchupNote(run.key, "gave_up:" + AutoUpdate.Failure.busy.rawValue + Self.catchupNoteReasons(run.lastWhy))
        var offer = run
        offer.wait = QuietWait(since: hooks.awake())
        catchup = nil
        if hooks.settings().on {  // updates on: never "wait for the owner": a quiet retry every launch and hour, beside the feed checks
          catchupBackoff = offer
          catchupRetryAt = hooks.awake() + Self.catchupRetryEvery
        } else {
          catchupOffer = offer
        }
        setStatus(.finishUpdate(version: options.appVersion ?? ""))
        sayOnce("catchup|offer|" + run.key, AutoUpdate.finishUpdateLine(options.appVersion ?? ""))
      }
      return
    }
    if !run.mainDone {
      var answer = hooks.restartMainOnto(run.commit)
      // #1872: a Main sitting at sign-in (starting, never up) on a Mac whose setup never finished is no Main to wait for: as if none ran
      if answer != .started, provenWithoutMain(run.setupUnfinished) { answer = .notNeeded }
      switch answer {
      case .started:
        run.mainDone = true
        run.deadline = now + options.healthWait  // the proof's time starts when the restart was accepted
      case .notNeeded:  // no Main runs: the next start takes the checkout as it is
        run.mainDone = true
        run.noMain = !(run.byOwner && hooks.startFailedMain())  // one that had given up starts on the new code, and is held to the proof
        if !run.noMain { run.deadline = now + options.healthWait }
      case .notYet: break  // Main is starting or somebody is typing: asked again at the next look
      case .refused: return catchupRollback(run, why: .unhealthy)
      }
    }
    if run.mainDone, !run.helperDone {
      switch hooks.restartHelperOnto(run.commit) {
      case .started:
        run.helperDone = true
        run.deadline = now + options.healthWait
      case .notNeeded: run.helperDone = true
      case .notYet: break
      case .refused: return catchupRollback(run, why: .unhealthy)
      }
    }
    // on the SDK its helper takes the restart, and still no Main comes up before the sign-in: the ordinary update's rule (`healthyOnNewApp`)
    if run.mainDone, !run.noMain, provenWithoutMain(run.setupUnfinished) {
      audit("healthy_without_main", ["version": options.appVersion ?? ""])
      run.noMain = true
    }
    if run.mainDone, run.helperDone, run.noMain || hooks.healthyAfterUpdate(run.commit, run.since), hooks.helperStartedAfter(run.since) {
      return catchupDone(run, proof: run.noMain ? "none" : "ok")
    }
    if now >= run.deadline { return catchupRollback(run, why: .unhealthy) }
    catchup = run
  }

  /// The updater's own `--prepare` (the checkout to the app's commit, packages installed), then the restarts.
  private func catchupMove(_ run: CatchupRun, now: Double) {
    if run.archive { return archiveCatchupMove(run, now: now) }
    setStatus(.preparing(version: options.appVersion ?? ""))
    guard stageScript(for: run.checkout) else { return catchupTransient(run.key, .install, beforeMove: true) }
    if let why = preflight(run.checkout) { return catchupTransient(run.key, why, beforeMove: true) }
    try? FileManager.default.removeItem(atPath: preparePath)
    guard catchupWritePending(run) else { return catchupTransient(run.key, .install, beforeMove: true) }  // before anything moves
    let out = runApply(applyArgs("--prepare", run, extra: ["--result", preparePath]), deps: true, timeout: options.prepareTimeout)
    let res = readResult(preparePath)
    guard out.ok, res?.ok == true else {
      let why = res?.why.flatMap(AutoUpdate.Failure.init(rawValue:)) ?? (out.timedOut ? .deps : .checkout)
      if why == .localCommits || why == .olderRelease {  // not a release this app knows: log, and leave it to the normal updater
        catchupClearPending()
        catchupNote(run.key, "skipped:" + why.rawValue)
        audit("catchup_skipped", ["why": why.rawValue])
        catchup = nil
        catchupBackoff = nil
        return setStatus(.idle)
      }
      let back = res?.restored != false
      return catchupTransient(run.key, why, line: back ? nil : AutoUpdate.notPutBackLine(options.appVersion ?? "this version"), clearPending: back)
    }
    catchupProve(run, now: now)
  }

  /// The code is in place: the restarts, and their proof.
  func catchupProve(_ run: CatchupRun, now: Double) {
    audit("catchup_prepared", ["commit": String(run.commit.prefix(12))])
    forgetMemoryHold()
    var r = run
    r.proving = true
    r.setupUnfinished = run.setupUnfinished && skipsMainGates  // a Main that came up during the move is held to the normal proof
    r.since = hooks.wall()
    r.deadline = now + options.healthWait  // for the restart to be accepted; counted again from the acceptance
    catchup = r
    setStatus(.restarting(version: options.appVersion ?? ""))
    catchupStep(now)
  }

  private func applyArgs(_ mode: String, _ run: CatchupRun, extra: [String]) -> [String] {
    // --version on a prepare also fetches the release's own tag, so the bridge's "bridge up" line names the new release
    let tag = mode == "--prepare" ? ["--version", options.appVersion ?? ""] : []
    return [mode, "--checkout", run.checkout, "--commit", run.commit, "--repo-url", options.repoURL, "--release-version", options.appVersion ?? ""]
      + tag + extra
  }

  private func catchupDone(_ run: CatchupRun, proof: String) {
    audit("catchup_done", ["commit": String(run.commit.prefix(12)), "proof": proof])
    if run.archive {  // proved: only now may the folder before go, and the note of the kit before
      cleanupArchive(run.checkout)
      disarmGuard()
    }
    catchupClearPending()
    catchupNote(run.key, "done")
    (hooks.postKept ?? hooks.post)(AutoUpdate.updatedLine(options.appVersion ?? "this version", restarted: !run.noMain))
    catchupBackoff = nil
    setStatus(.done(version: options.appVersion ?? ""))
    catchup = nil
  }

  /// The checkout on where it was (`--restore`). True: it is.
  private func catchupRestore(_ run: CatchupRun) -> Bool {
    if run.archive {
      _ = catchupWritePending(run)  // no longer "moved": a cut on the way back is put back at the next start too
      return restoreArchive(run.checkout, to: run.head)
    }
    let out = runApply(
      applyArgs("--restore", run, extra: ["--to", run.ref, "--result", catchupRestorePath]), deps: true, timeout: options.prepareTimeout)
    audit("catchup_restore", ["ok": out.ok ? "1" : "0", "exit": "\(out.status)"])
    return out.ok
  }

  /// The way back, as the updater has it: the checkout back (`catchupRestore`), Main (and the helper, if it was restarted) restarted
  /// onto that code, and the line says how to finish when one of them could not be.
  private func catchupRollback(_ run: CatchupRun, why: AutoUpdate.Failure) {
    let back = catchupRestore(run)
    let stillDown = back && run.agentWasDown && !run.noMain  // with no Main to prove it is the helper that failed: counted as ever
    let version = options.appVersion ?? "this version"
    var line =
      !back
      ? AutoUpdate.notPutBackLine(version)
      : stillDown ? AutoUpdate.agentStillDownFinishLine(version) : AutoUpdate.failedLine(version, why: why, old: "the older agent code")
    if back {
      var answers = [hooks.restartMainOnto(run.head)]
      if run.helperDone { answers.append(hooks.restartHelperOnto(run.head)) }
      audit("rollback_restart_main", ["answer": answers.map { "\($0)" }.joined(separator: ",")])
      if answers.contains(where: { $0 == .refused || $0 == .notYet }) { line = AutoUpdate.restartByHandLine(line) }
    }
    if stillDown {  // not the new code's fault: no try is used up, and the next launch takes it up again
      audit("catchup_failed", ["why": why.rawValue, "agent_was_down": "1"])
      catchupBackoff = nil
      catchup = nil
      catchupClearPending()
      setStatus(.failed(line: line, logPath: logPathForOwner, cause: AutoUpdate.agentWasDownCause))
      return sayOnce("catchup|" + run.key + "|agent_was_down", line)
    }
    catchupTransient(run.key, back ? why : .rollbackFailed, line: line, clearPending: back)
  }
}
