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
  /// The checkout is moved and the restarts are being asked for; `since` is the wall time it was (what the proofs must start after).
  var proving = false
  var since = 0.0
  /// The awake time the next acceptance or the proof must be in by; counted from the last restart that was accepted, not from the move.
  var deadline = 0.0
  var mainDone = false
  var helperDone = false
  /// No Main runs (`.notNeeded`): there is no bridge to prove, only the helper.
  var noMain = false
  /// A run that a quit or a crash cut off: the checkout is already on the commit, so the wait is followed by the restarts, not by a move.
  var resumed = false
}

extension AutoUpdater {
  var catchupPath: String { dir + "/catchup.json" }
  var catchupRestorePath: String { dir + "/catchup-restore.json" }
  /// Written BEFORE `--prepare` moves the checkout, removed when the run ends (done, or rolled back): one left behind is a run that a quit or a
  /// crash cut off, and the next launch finishes it or puts it right (`catchupResume`).
  var catchupPendingPath: String { dir + "/catchup-pending.json" }

  private func catchupWritePending(_ run: CatchupRun) -> Bool {
    let o: [String: String] = [
      "commit": run.commit, "old_head": run.head, "ref": run.ref, "key": run.key, "mode": hooks.sdkMainUp() ? "sdk" : "cli",
      "at": ISOTime.string(hooks.wall()),
    ]
    guard let d = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]) else { return false }
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    return (try? AtomicFile.write(d, to: catchupPendingPath, mode: 0o600)) != nil
  }

  private func catchupClearPending() { try? FileManager.default.removeItem(atPath: catchupPendingPath) }

  /// A run that was cut off, by what the checkout is on now: the new commit (the move happened: restart and prove, as a live run does), the
  /// old head (it never moved: the record goes and the normal look follows), anything else (somebody moved it: the record goes, said once).
  /// True when this launch's look is over.
  private func catchupResume(co: String, head: String, version: String, on: Bool) -> Bool {
    guard let d = FileManager.default.contents(atPath: catchupPendingPath), d.count < 4096,
      let p = (try? JSONSerialization.jsonObject(with: d)) as? [String: String],
      let commit = p["commit"], let old = p["old_head"], let ref = p["ref"], let key = p["key"], Self.isCommit(commit), Self.isCommit(old)
    else {
      if FileManager.default.fileExists(atPath: catchupPendingPath) { audit("catchup_pending_dropped", ["why": "unreadable"]) }
      catchupClearPending()
      return false
    }
    if head == old {
      audit("catchup_pending_dropped", ["why": "never_moved"])
      catchupClearPending()
      return false
    }
    guard head == commit else {
      audit("catchup_pending_dropped", ["why": "checkout_elsewhere", "head": String(head.prefix(12))])
      catchupClearPending()
      let line = AutoUpdate.failedLine(version, why: .checkout, old: "the older agent code")
      fail(line)
      sayOnce("catchup|interrupted|" + key, line)
      return true
    }
    let tries = catchupTries(key)
    guard tries < Self.catchupMaxTries else {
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
    var run = CatchupRun(
      checkout: co, head: old, commit: commit, ref: ref, key: key, wait: QuietWait(since: hooks.awake()), owner: hooks.ownerActivity())
    run.resumed = true
    run.since = ISOTime.parse(p["at"] ?? "") ?? hooks.wall()  // a restart the cut-off run did get to counts as proof; an older start does not
    guard on else {  // automatic updates are off: nothing restarts; the owner is offered the step, and the checkout stays on the commit
      catchupOffer = run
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

  private func catchupNote(_ key: String, _ what: String) {
    var r = catchupRecord()
    if r.count > 50 { r = [:] }
    r[key] = what + " " + ISOTime.string(hooks.wall())
    guard let d = try? JSONSerialization.data(withJSONObject: r, options: [.sortedKeys]) else { return }
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try? AtomicFile.write(d, to: catchupPath, mode: 0o600)
  }

  private func catchupTries(_ key: String) -> Int {
    guard let v = catchupRecord()[key] else { return 0 }
    // anything that is not a count of tries (gave_up, done, head_ahead, skipped) closes the pair: it is at the cap
    guard v.hasPrefix("tries:") else { return Self.catchupMaxTries }
    return Int(v.dropFirst(6).prefix { $0.isNumber }) ?? 0
  }

  /// A failure that may pass (a fetch, the packages, a proof that came late, a wait that ended): counted, and tried again on the next launch
  /// until `catchupMaxTries`; then the pair stops for good and the notice is the last word. The failure is in the window every time and
  /// in the thread once per reason (`line`: other words for it).
  private func catchupTransient(
    _ key: String, _ why: AutoUpdate.Failure, line: String? = nil, say: Bool = true, clearPending: Bool = true
  ) {
    let n = catchupTries(key) + 1
    audit("catchup_failed", ["why": why.rawValue, "try": "\(n)"])
    catchupNote(key, n >= Self.catchupMaxTries ? "gave_up:" + why.rawValue : "tries:\(n) " + why.rawValue)
    catchup = nil
    if clearPending { catchupClearPending() }  // the checkout is back; when it could not be put back the record stays, and the next launch settles it
    guard say || n >= Self.catchupMaxTries else { return setStatus(.idle) }
    let words = line ?? AutoUpdate.failedLine(options.appVersion ?? "this version", why: why, old: "the older agent code")
    fail(words)
    sayOnce("catchup|" + key + "|" + why.rawValue, words)
  }

  private static func isCommit(_ s: String?) -> Bool {
    guard let s, s.count == 40 else { return false }
    return s.allSatisfy { $0.isHexDigit && $0.isASCII && !$0.isUppercase }
  }

  /// At launch, once, with the updater idle. Decides whether the checkout is behind this app; only then does a run start (updates on) or
  /// the owner is offered "Finish update" (updates off). Everything that is not a plain "behind" is a log line, except what the owner can fix.
  func catchupBegin(on: Bool) {
    let skip = { (why: String) in self.audit("catchup_skipped", ["why": why]) }
    guard let commit = options.bundledCommit?.lowercased(), Self.isCommit(commit) else { return skip("no_bundled_commit") }
    guard let version = options.appVersion, !AutoUpdate.isTranslocated(options.appPath) else { return skip("no_version_or_translocated") }
    // the same checkout the updater uses: a recorded or stamped clone Talos manages, never an owner's own code folder
    guard let co = hooks.checkout() else { return skip("no_managed_checkout") }
    guard stageScript(for: co) else { return skip("no_script") }
    if let why = preflight(co) {
      if why == .dirty {  // the owner can fix this one: said once, not only logged
        let line = AutoUpdate.failedLine(version, why: .dirty, old: "the older agent code", detail: dirtyDetail)
        sayOnce("catchup|dirty|" + commit, line)
      }
      return skip("checkout_" + why.rawValue)
    }
    guard let head = git(co, ["rev-parse", "HEAD"])?.lowercased() else { return skip("no_head") }
    if FileManager.default.fileExists(atPath: catchupPendingPath), catchupResume(co: co, head: head, version: version, on: on) { return }
    if head == commit { return skip("same_commit") }
    let key = commit + "|" + head
    if let rec = catchupRecord()[key] {
      if !rec.hasPrefix("tries:") { return skip(rec.hasPrefix("gave_up") ? "gave_up_after_tries" : "already_tried") }
      if catchupTries(key) >= Self.catchupMaxTries { return skip("gave_up_after_tries") }
    }
    guard fetchCommit(co, commit) else {
      if hooks.offline() { return skip("offline") }  // not the app's fault, and not held against the pair
      return catchupTransient(key, .commit)
    }
    // only forward: a checkout that is ahead of this app's commit is left to the normal updater (never moved back)
    if gitRun(co, ["merge-base", "--is-ancestor", commit, "HEAD"])?.ok == true {
      catchupNote(key, "head_ahead")
      return skip("head_ahead")
    }
    let ref = git(co, ["symbolic-ref", "--quiet", "--short", "HEAD"]) ?? head
    let run = CatchupRun(
      checkout: co, head: head, commit: commit, ref: ref, key: key, wait: QuietWait(since: hooks.awake()), owner: hooks.ownerActivity())
    guard on else {  // automatic updates are off: nothing is applied; the owner is offered the step once, and it runs on their press
      catchupOffer = run
      audit("catchup_offered", ["commit": String(commit.prefix(12)), "head": String(head.prefix(12))])
      setStatus(.finishUpdate(version: version))
      return sayOnce("catchup|offer|" + key, AutoUpdate.finishUpdateLine(version))
    }
    audit("catchup_waiting", ["commit": String(commit.prefix(12)), "head": String(head.prefix(12))])
    catchup = run
  }

  /// The window's Finish update: the same run, with the owner's yes.
  public func finishCatchup() {
    queue.async {
      guard var run = self.catchupOffer else { return }
      self.catchupOffer = nil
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
      var quiet = hooks.look().isEmpty
      let ownerNow = hooks.ownerActivity()
      if ownerNow != run.owner {
        quiet = false
        run.owner = ownerNow
      }
      if quiet, !(hooks.healthy() || hooks.sdkMainUp()) || !hooks.mainCanRestart() { quiet = false }
      switch run.wait.look(quiet: quiet, now: now, cap: options.quietCap) {
      case .go:
        guard run.resumed else { return catchupMove(run, now: now) }
        run.proving = true  // already moved: only the restarts and their proof are left
        run.deadline = now + options.healthWait
        catchup = run
        setStatus(.restarting(version: options.appVersion ?? ""))
        catchupStep(now)
      case .wait: catchup = run
      case .gaveUp:
        audit("gave_up_waiting", ["why": "catchup"])
        catchupTransient(run.key, .busy, say: false)  // counted: a Mac that is never quiet stops being asked after 3 launches
      }
      return
    }
    if !run.mainDone {
      switch hooks.restartMainOnto(run.commit) {
      case .started:
        run.mainDone = true
        run.deadline = now + options.healthWait  // the proof's time starts when the restart was accepted
      case .notNeeded:  // no Main runs: the next start takes the checkout as it is
        run.mainDone = true
        run.noMain = true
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
    if run.mainDone, run.helperDone, run.noMain || hooks.healthyAfterUpdate(run.commit, run.since), hooks.helperStartedAfter(run.since) {
      return catchupDone(run, proof: run.noMain ? "none" : "ok")
    }
    if now >= run.deadline { return catchupRollback(run, why: .unhealthy) }
    catchup = run
  }

  /// The updater's own `--prepare` (the checkout to the app's commit, packages installed), then the restarts.
  private func catchupMove(_ run: CatchupRun, now: Double) {
    setStatus(.preparing(version: options.appVersion ?? ""))
    guard stageScript(for: run.checkout) else { return catchupTransient(run.key, .install) }
    if let why = preflight(run.checkout) { return catchupTransient(run.key, why) }
    try? FileManager.default.removeItem(atPath: preparePath)
    guard catchupWritePending(run) else { return catchupTransient(run.key, .install) }  // before anything moves
    let out = runApply(applyArgs("--prepare", run, extra: ["--result", preparePath]), deps: true, timeout: options.prepareTimeout)
    let res = readResult(preparePath)
    guard out.ok, res?.ok == true else {
      let why = res?.why.flatMap(AutoUpdate.Failure.init(rawValue:)) ?? (out.timedOut ? .deps : .checkout)
      if why == .localCommits || why == .olderRelease {  // not a release this app knows: log, and leave it to the normal updater
        catchupClearPending()
        catchupNote(run.key, "skipped:" + why.rawValue)
        audit("catchup_skipped", ["why": why.rawValue])
        catchup = nil
        return setStatus(.idle)
      }
      return catchupTransient(run.key, why, clearPending: res?.restored != false)
    }
    audit("catchup_prepared", ["commit": String(run.commit.prefix(12))])
    var r = run
    r.proving = true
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
    catchupClearPending()
    catchupNote(run.key, "done")
    hooks.post(AutoUpdate.updatedLine(options.appVersion ?? "this version"))
    setStatus(.done(version: options.appVersion ?? ""))
    catchup = nil
  }

  /// The way back, as the updater has it: the checkout on where it was (`--restore`), Main (and the helper, if it was restarted) restarted
  /// onto that code, and the line says how to finish when one of them could not be.
  private func catchupRollback(_ run: CatchupRun, why: AutoUpdate.Failure) {
    let out = runApply(
      applyArgs("--restore", run, extra: ["--to", run.ref, "--result", catchupRestorePath]), deps: true, timeout: options.prepareTimeout)
    audit("catchup_restore", ["ok": out.ok ? "1" : "0", "exit": "\(out.status)"])
    var line = AutoUpdate.failedLine(options.appVersion ?? "this version", why: out.ok ? why : .rollbackFailed, old: "the older agent code")
    if out.ok {
      var answers = [hooks.restartMainOnto(run.head)]
      if run.helperDone { answers.append(hooks.restartHelperOnto(run.head)) }
      audit("rollback_restart_main", ["answer": answers.map { "\($0)" }.joined(separator: ",")])
      if answers.contains(where: { $0 == .refused || $0 == .notYet }) { line = AutoUpdate.restartByHandLine(line) }
    }
    catchupTransient(run.key, out.ok ? why : .rollbackFailed, line: line, clearPending: out.ok)
  }
}
