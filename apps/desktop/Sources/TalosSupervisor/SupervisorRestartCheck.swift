import Foundation
import TalosDesktopCore

/// What the supervisor keeps for `main-restart-check.json`. Queue-confined with the rest of `RecoveryState`.
struct RestartCheckState {
  /// Monotonic time of the last write; nil before the first.
  var writtenAt: Double?
  /// Something in `last` changed: write at this tick, not at the next 5 s.
  var dirty = false
  /// The last write failed and was logged; the next failure is not logged again (a write is tried every 5 s).
  var writeFailing = false
  /// `last` was read back from the file a previous run of the app wrote (once, at the first write).
  var loaded = false
  var last: MainRestartCheck.Last?
  /// The request whose restart is being followed: from when it was acted on (monotonic) until it came back or the next request.
  var following: Following?
  /// How often the request lines go out, and the one post in flight (`MainRestartCheck.PhoneLines`).
  var lines = MainRestartCheck.PhoneLines()
  /// Refusal lines that came due while another post was running: one slot per kind (a routine refusal and a forged proof's alert have
  /// their own 120 s, so neither takes the other's place), the newest of a kind kept. They are sent once that post has ended, the alert
  /// first, each through `take` with its own spacing, unless a later request is acted on first (`HeldLine.survivesARestart`). Every hold
  /// ends in the audit log.
  var heldRefusals: [MainRestartCheck.PhoneLine: HeldLine] = [:]
  /// The dialog Main sits on at the Mac, and since when (unix seconds, first seen by this tick): `needs_you` in the file.
  var needsYou: (kind: String, since: Double)?
  /// The usage-limit screen's reset (unix seconds), worked out when it appeared: `needs_you.resets_at`, written only under that kind.
  var resetsAt: Double?

  struct HeldLine {
    var kind: MainRestartCheck.PhoneLine
    var asMac: Bool
    /// True of what stays true after a later request is acted on: a forged proof's alert, and a refusal that carries the phone-clock lead
    /// (both are about the owner's proof or phone, not about this one request not restarting Main).
    var survivesARestart: Bool
    var text: (String?) -> String
  }

  struct Following {
    var controlId: String
    var actedAt: Double
    /// The audit log has said once that this request's stall line waits for a running post (`restart_stall_held`).
    var stallHeldNoted = false
    /// A newer request has been refused: its outcome is `last` now, and this request's own outcomes (stalled, came back) no longer replace it.
    var newerOutcome = false
    /// The one phone line about a stall (or the dev-channel line `postDevWaitingToPhone` already sent) has gone out.
    var phoneTold = false
  }
}

/// `$TALOS_APP_HOME/main-restart-check.json` (docs/bridge.md; `MainRestartCheck` decides): on the supervisor's own tick, at most every
/// `Timings.restartCheckEvery` (5 s) and at once when a request's outcome changes. Only the copy holding the session lock writes it, as only
/// that copy acts on a request; a second copy of the app writes nothing, so the file goes stale rather than say what the other copy would do.
extension Supervisor {
  var restartCheckPath: String { talosAppHome + "/" + MainRestartCheck.fileName }

  /// The dialog Main waits on the owner for, by name: one Talos never answers, or its startup warning held. The alarms that are not a
  /// dialog (stuck, not reading, no bridge, no relay) are what a restart is for, so they are not "needs you" here.
  static func mainNeedsYouKind(_ n: NeedsYou?) -> String? {
    switch n {
    case .dialog(let label)?: return label
    case .confirmColdStart?, .restartNotConfirmed?: return MainRestartCheck.devWarningLabel
    case .stuck?, .startStalled?, .bridgeNotLive?, .relayUnreachable?, .notReading?, .stalled?, nil: return nil
    }
  }

  func restartCheckTick(_ now: Double) {
    guard holdsSessionLock else { return }
    postHeldRefusals()
    followRequest(now)
    let kind = Self.mainNeedsYouKind(needsYou)
    if kind != recovery.restartCheck.needsYou?.kind {
      recovery.restartCheck.needsYou = kind.map { ($0, options.wallClock() / 1000) }
      recovery.restartCheck.dirty = true
    }
    let due = recovery.restartCheck.writtenAt.map { abs(now - $0) >= timings.restartCheckEvery } ?? true
    guard due || recovery.restartCheck.dirty else { return }
    writeRestartCheck(now)
  }

  /// The answer, from the same inputs the next start would use: the launch env, `claude` as a start resolves it, the seal over the
  /// fingerprint `launchLocked` would store, the cold-start budget, the typing check `devDialogInputs` uses, Stop and the gap.
  func restartCheckVerdict(_ now: Double) -> MainRestartCheck.Verdict {
    guard !configUnreadable else { return MainRestartCheck.unknownVerdict }
    let env = launchEnv()
    let claude = whichClaude(env: env)
    var isDir: ObjCBool = false
    let folder = config.expandedAgentDir(home: options.home)
    let blocked: Bool = { if case .blocked = phase { return true } else { return false } }()
    let enabled = config.autoConfirmRestart
    let launchArgs = withChannelsFlag(config.args)
    let expects = MainChannelFlag.passes(launchArgs)
    if let claude { resealAfterSignerChange(claude: claude, announce: false) }
    let inputs = MainRestartCheck.Inputs(
      configReadable: true, claudeFound: claude != nil,
      folderExists: FileManager.default.fileExists(atPath: folder, isDirectory: &isDir) && isDir.boolValue,
      sessionIdValid: config.session.id.map(ResumeRewrite.isUUID) ?? true, expectsDevDialog: expects,
      autoConfirm: enabled, isMain: options.name == TmuxCommands.mainSession,
      launchedChannels: AutoConfirmGuard.channels(inArgv: launchArgs),
      seal: claude.map { MainRestartCheck.seal(config, resolvedClaude: $0, trust: options.launchTrust, args: launchArgs) } ?? .launchChanged,
      // read only when it could matter, as the guard's own input is: a tmux call
      clientsMayBeTyping: expects && enabled && clientsMayBeTyping(), coldLoop: coldLoop, now: now, takeoverHeld: blocked,
      ownerStopped: ownerStopped,
      // the file answers for an agent's request, which is held to both stamps
      sinceLastRequest: recovery.sinceLastRequest(owner: false, awake: options.awake()))
    return MainRestartCheck.decide(inputs)
  }

  private func writeRestartCheck(_ now: Double) {
    let path = restartCheckPath
    if !recovery.restartCheck.loaded {
      recovery.restartCheck.loaded = true
      // A relaunch keeps what came of the last request: read back strictly, and only when this run has none of its own. The file may
      // have been forged since (the guards stop a session's direct routes to it, not a determined process), so only the outcome, the id
      // and the time come back, and `detail` only when it is one of this app's own labels: no text of anyone else's is served again.
      if recovery.restartCheck.last == nil {
        recovery.restartCheck.last = MainRestartCheck.Last.parse(probe.readFile(path)).map(MainRestartCheck.Last.ownLabelsOnly)
      }
    }
    let data = MainRestartCheck.encode(
      at: options.wallClock() / 1000, verdict: restartCheckVerdict(now), last: recovery.restartCheck.last,
      needsYou: recovery.restartCheck.needsYou, resetsAt: recovery.restartCheck.resetsAt)
    recovery.restartCheck.writtenAt = now
    recovery.restartCheck.dirty = false
    do {
      try AtomicFile.write(data, to: path, mode: 0o600)
      if recovery.restartCheck.writeFailing {
        recovery.restartCheck.writeFailing = false
        audit("restart_check_written", [:])
      }
    } catch {
      // the reader then finds the file stale and says no: never a yes that is not there. Logged once per run of failures.
      if !recovery.restartCheck.writeFailing { audit("restart_check_write_failed", ["error": "\(error)"]) }
      recovery.restartCheck.writeFailing = true
    }
  }

  // MARK: what came of a request

  func requestActedOn(_ controlId: String, now: Double) {
    recovery.restartCheck.following = .init(controlId: controlId, actedAt: now)
    // "Main was not restarted" must not land after a restart that did happen: a routine refusal still held for a post is dropped. A
    // forged proof's alert and a refusal with the phone-clock lead stay (they are about the owner's proof or phone, true whatever came after).
    for (kind, held) in recovery.restartCheck.heldRefusals where !held.survivesARestart {
      recovery.restartCheck.heldRefusals[kind] = nil
      audit("restart_line_dropped", ["kind": kind.rawValue, "why": "superseded"])
    }
  }

  /// A refused request, whoever asked: recorded, and the owner told in one line (the Mac's own words: a reason from the closed list).
  /// `mayBeThePhone`: a request with no proof and no thread, as a bridge older than the proof writes for the phone's button; the line
  /// then also says how to restart anyway. `lead`: a fixed line of the Mac's own that goes first (`MainRestartCheck.clockPhoneLine`).
  func requestRefused(_ controlId: String, reason: String, mayBeThePhone: Bool = false, lead: String? = nil) {
    endFollow(of: controlId)
    recordOutcome(.init(controlId: controlId, at: options.wallClock() / 1000, outcome: .refused, detail: reason))
    postRequestLine(.refused, hold: true, survivesARestart: lead != nil) { _ in
      if let lead { return lead + " " + MainRestartCheck.refusedPhoneLine(reason) }
      return mayBeThePhone ? MainRestartCheck.refusedUnprovedPhoneLine(reason) : MainRestartCheck.refusedPhoneLine(reason)
    }
  }

  /// A request whose owner's proof did not verify: recorded as refused (no detail: no reason from the list fits), and one fixed line.
  func requestProofBad(_ controlId: String) {
    endFollow(of: controlId)
    recordOutcome(.init(controlId: controlId, at: options.wallClock() / 1000, outcome: .refused))
    postRequestLine(.proofBad, hold: true, survivesARestart: true) { _ in MainRestartCheck.proofBadPhoneLine }
  }

  /// A refusal ends the follow of the request it refuses, never the follow of another one: a second request refused (too soon, say) while
  /// the first one's restart is being followed must not make that restart's stall go untold. The follow goes on, but the refusal is `last`
  /// now (the newest request the app read), so the followed request's own outcomes stop being recorded (`Following.newerOutcome`).
  private func endFollow(of controlId: String) {
    guard var f = recovery.restartCheck.following else { return }
    if f.controlId == controlId {
      recovery.restartCheck.following = nil
    } else {
      f.newerOutcome = true
      recovery.restartCheck.following = f
    }
  }

  /// Whether this Mac knows a thread by `id` (config.json or workers.json): only then is the id named in the owner's line.
  func threadIsKnown(_ id: String) -> Bool {
    MainRestartCheck.knownThreadIds(
      configJson: probe.readFile(talosAppHome + "/config.json"), workersJson: probe.readFile(talosAppHome + "/workers.json")
    ).contains(id)
  }

  /// The one way the four request lines go out: spaced and one at a time (`MainRestartCheck.PhoneLines`: at most 30 an hour of each
  /// kind, one `talos-app post` child at a time). A line that may not go is dropped, and the audit log says so. `hold`: a line that is only
  /// held back by a post still running is kept and sent when that post has ended (`postHeldRefusals`), not dropped; a line held back by
  /// the spacing is dropped as before, and so is a held one that is retried inside the spacing. One line is kept per kind, the newest
  /// (the older one is dropped as `replaced`). A held line that is replaced or dropped for a later request says so in the audit log, so
  /// every `restart_line_held` row has an end. `survivesARestart`: see `HeldLine`.
  func postRequestLine(
    _ kind: MainRestartCheck.PhoneLine, asMac: Bool = true, hold: Bool = false, survivesARestart: Bool = false,
    _ text: @escaping (String?) -> String
  ) {
    guard recovery.restartCheck.lines.take(kind, awake: options.awake()) else {
      let inFlight = recovery.restartCheck.lines.inFlight
      if hold, inFlight {
        if recovery.restartCheck.heldRefusals[kind] != nil { audit("restart_line_dropped", ["kind": kind.rawValue, "why": "replaced"]) }
        recovery.restartCheck.heldRefusals[kind] = .init(kind: kind, asMac: asMac, survivesARestart: survivesARestart, text: text)
        audit("restart_line_held", ["kind": kind.rawValue, "why": "in_flight"])
        return
      }
      audit("restart_line_dropped", ["kind": kind.rawValue, "why": inFlight ? "in_flight" : "spaced"])
      return
    }
    audit("restart_line_post", ["kind": kind.rawValue])
    let me = WeakRef(self)
    postToPhone(
      asMac: asMac, text, done: { me.value?.recovery.restartCheck.lines.finished() },
      // a post that failed told the owner nothing: the next refusal line of its kind may go once inside the spacing (its mark stays)
      result: { if $0 == .failed { me.value?.recovery.restartCheck.lines.failed(kind) } })
  }

  /// Each tick: the refusal lines that waited for a running post go once no post runs, the forged proof's alert first, one at a time (the
  /// next waits for the next tick). Each goes through `take` with its own kind's spacing: one that is inside it is dropped as `spaced`
  /// (audited) and the next is tried at once.
  private func postHeldRefusals() {
    for kind in [MainRestartCheck.PhoneLine.proofBad, .refused] {
      guard !recovery.restartCheck.lines.inFlight else { return }
      guard let held = recovery.restartCheck.heldRefusals.removeValue(forKey: kind) else { continue }
      postRequestLine(held.kind, asMac: held.asMac, held.text)
    }
  }

  /// The owner's line for a restart a session asked for and this app is acting on. `why` is the session's text (made plain when read,
  /// `AgentRequest.plainText`), so it never goes out as the Mac's own row (`asMac: false`): only through `talos-app post`.
  func announceAgentRestart(_ r: AgentRequest) {
    let known = r.byThread.map { threadIsKnown($0) }
    postRequestLine(.restarting, asMac: false) { _ in
      MainRestartCheck.restartingPhoneLine(byThread: r.byThread, known: known ?? false, why: r.why, noProof: r.proof == .none)
    }
  }

  private func recordOutcome(_ last: MainRestartCheck.Last) {
    let was = recovery.restartCheck.last
    // the same outcome again is not news (its time stays the first sighting's)
    if let was, was.controlId == last.controlId, was.outcome == last.outcome, was.detail == last.detail { return }
    recovery.restartCheck.last = last
    recovery.restartCheck.dirty = true
    audit("restart_outcome", ["id": last.controlId, "outcome": last.outcome.rawValue, "detail": last.detail ?? ""])
  }

  /// Each tick while a request's restart is followed: `came_back` once its start is running (the warning answered, or none expected),
  /// `stalled` while it waits for the owner (a dialog Talos does not answer, its warning held, a start that shows nothing known, a start
  /// that could not be made). A stall that the owner then answers ends as `came_back`. The first stall of any kind also sends the phone
  /// one line naming it (`postToPhone`: `talos-app post`, run by this app, so no bridge of Main's is needed), unless the dev-channel line
  /// already went. While another post runs (the request's own line) the stall waits: it is told on the first tick after that post ends.
  /// Once a newer request has been refused (`newerOutcome`) its refusal is `last`: this request's stall and `came_back` are not recorded
  /// over it, and the phone line goes as before.
  private func followRequest(_ now: Double) {
    guard var f = recovery.restartCheck.following else { return }
    defer { if recovery.restartCheck.following != nil { recovery.restartCheck.following = f } }
    // every stall is recorded; the first one of a request also tells the owner in one line (unless the dev-channel line already went)
    let stall = { (detail: String) in
      if !f.newerOutcome {
        self.recordOutcome(.init(controlId: f.controlId, at: self.options.wallClock() / 1000, outcome: .stalled, detail: detail))
      }
      if self.launch?.devCard.phonePosted == true, f.actedAt <= (self.launch?.startedAt ?? -.infinity) { f.phoneTold = true }
      guard !f.phoneTold else { return }
      // a post still running (the request's own line, say) takes no second one: this stall is looked at again on the next tick, not told
      // as done and lost (a stall can come seconds after the request, a post may run a minute). The flood limit is `take`'s, as before.
      guard !self.recovery.restartCheck.lines.inFlight else {
        if !f.stallHeldNoted {
          f.stallHeldNoted = true
          self.audit("restart_stall_held", ["why": "in_flight"])
        }
        return
      }
      f.phoneTold = true
      self.postRequestLine(.stalled) { _ in MainRestartCheck.stallPhoneLine(detail) }
    }
    guard let l = launch, l.startedAt >= f.actedAt else {
      // no start of its own yet: the restart's stop is still running, or the start could not be made
      switch phase {
      case .blocked: stall(MainRestartCheck.stallBlocked)
      case .stopped(let r) where r != .user: stall(MainRestartCheck.stallNotStarted)
      default: break
      }
      return
    }
    if phase == .running, cameBack(l, now) {
      if !f.newerOutcome { recordOutcome(.init(controlId: f.controlId, at: options.wallClock() / 1000, outcome: .cameBack)) }
      recovery.restartCheck.following = nil
      return
    }
    switch needsYou {
    case .dialog(let label)?: stall(label)
    case .confirmColdStart?, .restartNotConfirmed?: stall(MainRestartCheck.devWarningLabel)
    case .startStalled?: stall(MainRestartCheck.stallNothingKnown)
    default: break
    }
  }

  /// Ready, as the start itself judges it: `.running` alone is not (a launch with no dev-channel flag is `.running` from its spawn, with
  /// folder trust possibly still to come). A readable screen with no dialog on it, and Claude's input box up (`claudeIsReady`), or, for a
  /// pane that draws no box Talos knows, nothing for `noticeWait` since the spawn (the start's own "ready without the dialog" rule).
  private func cameBack(_ l: Launch, _ now: Double) -> Bool {
    if l.expectsDevDialog, !l.dialogAnswered { return false }
    guard let rows = host.visibleRows() else { return false }
    let live = DialogMatcher.liveDialog(rows)
    if DialogMatcher.liveClassify(rows).isDialog || live != .none { return false }
    return Self.claudeIsReady(rows: rows, live: live, warningLive: DialogMatcher.liveDevChannels(rows))
      || now - l.startedAt >= timings.noticeWait
  }
}

extension Supervisor {
  /// The launch fingerprint and parts of `c`, over the flags as Main is launched with them (the channels flag included).
  func launchFingerprint(_ c: DesktopConfig, _ claude: String) -> String { c.launchFingerprint(resolvedClaude: claude, args: withChannelsFlag(c.args)) }
  func launchParts(_ c: DesktopConfig, _ claude: String) -> [String: String] { c.launchParts(resolvedClaude: claude, args: withChannelsFlag(c.args)) }

  /// After a re-sign by the same team, the seal's key (made by the earlier signer) cannot be read: make the seal again under this signer's
  /// own key when the launch it stands for is this one (`LaunchSeal.resealAfterSignerChange`), so the owner need not be at the Mac. Tried
  /// over the launched flags and over the saved ones (an install from before the channels flag), as `migrateChannelsFlagSeal` is.
  /// `announce`: audit a refusal (a start; the heartbeat asks every few seconds and must not fill the log).
  @discardableResult
  func resealAfterSignerChange(claude: String, announce: Bool) -> LaunchSeal.SignerChange {
    if LaunchSeal.adoptLegacySeal(&config, trust: options.launchTrust) {
      saveConfig()
      audit("signer_seal_moved", [:])
    }
    let r = LaunchSeal.resealAfterSignerChange(
      &config,
      candidates: [
        (launchFingerprint(config, claude), launchParts(config, claude)),
        (config.launchFingerprint(resolvedClaude: claude), config.launchParts(resolvedClaude: claude)),
      ], trust: options.launchTrust)
    switch r {
    case .resealed(let basis):
      saveConfig()
      audit("signer_reseal", ["basis": basis.rawValue, "acl_team": "matched"])
    case .differentTeam(let why) where announce: audit("signer_reseal_refused", ["why": why.rawValue])
    case .failed where announce: audit("signer_reseal_failed", [:])
    default: break
    }
    return r
  }

  /// An install whose launch was confirmed before the channels flag was added to every launch (so over its saved flags) is sealed once more
  /// over the flags it now launches with, with an audit row. Only when the old seal verifies; nothing is ever sealed that was not confirmed.
  func migrateChannelsFlagSeal(claude: String) {
    let launched = withChannelsFlag(config.args)
    guard launched != config.args else { return }
    let now = launchFingerprint(config, claude)
    let confirmedNow = LaunchSeal.isConfirmed(config, fingerprint: now, parts: launchParts(config, claude), trust: options.launchTrust)
    // a seal over the saved flags that exists now (an install confirmed before the flag was added to every launch)
    let oldSealed = config.confirmedLaunch == config.launchFingerprint(resolvedClaude: claude)
    var resealed = false
    if !confirmedNow,
      LaunchSeal.isConfirmed(
        config, fingerprint: config.launchFingerprint(resolvedClaude: claude), parts: config.launchParts(resolvedClaude: claude),
        trust: options.launchTrust),
      LaunchSeal.confirm(&config, fingerprint: now, parts: launchParts(config, claude), trust: options.launchTrust)
    {
      saveConfig()
      audit("channels_flag_reseal", [:])
      resealed = true
    }
    // The saved command carries the flag too (the fingerprint is over the launched flags either way, so nothing is asked again), unless
    // that would lose an old seal that could not be carried over now (the Keychain unreadable at this start): the next start tries again.
    guard confirmedNow || resealed || !oldSealed else { return }
    config.args = launched
    saveConfig()
    audit("channels_flag_saved", [:])
  }

  /// The arguments Main is launched with: its saved ones, plus the channels flag when the app asks for it (`Options.addsChannelsFlag`).
  /// A thread's supervisor never gets it.
  func withChannelsFlag(_ args: [String]) -> [String] {
    options.name == TmuxCommands.mainSession && options.addsChannelsFlag ? MainChannelFlag.ensured(args) : args
  }
}
