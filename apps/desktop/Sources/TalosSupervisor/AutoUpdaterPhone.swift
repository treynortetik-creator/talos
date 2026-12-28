import Foundation
import TalosDesktopCore

/// What the phone's half needs to remember in this run (#1672). `write` may be called from any thread; the rest is the updater's queue only.
final class PhoneUpdateBox: @unchecked Sendable {
  /// The file is rewritten this often even when nothing changed: the bridge offers nothing from a file an app no longer writes.
  static let rewriteEvery: Double = 30
  static let lookEvery: Double = 2

  var timer: DispatchSourceTimer?
  /// When this run began to look (wall ms): a tap signed before is not taken, since what an earlier run did with it is not known.
  var since: Double = .infinity
  /// The taps already decided on (`RestartProofCheck.usedKey`). In memory is enough: none from before `since` is ever taken.
  var used: Set<String> = []
  /// The newest signed time (unix ms) of a request that verified, a Cancel too and whatever came of it: one signed at or before it is not
  /// taken, so an Update held back on its way cannot undo a later Cancel. Kept in `markFile` as well.
  var markMs: Double = 0
  /// `{"v":1,"signed_ms":<n>}` in the updater's folder, like the restart's own mark.
  static let markFile = "phone-request-mark.json"

  private let lock = NSLock()
  private var asked: PhoneUpdateStatus.Asked?
  private var isOn = false
  private var last: PhoneUpdateStatus?
  private var lastAt = -Double.infinity

  /// False until the looks begin (no Talos home may exist yet) and after they end.
  var on: Bool {
    get { lock.withLock { isOn } }
    set { lock.withLock { isOn = newValue } }
  }

  func answer(_ id: String, _ outcome: PhoneUpdateStatus.Outcome) {
    lock.withLock { asked = .init(control_id: id, outcome: outcome) }
  }

  func write(to path: String, now: Double, _ make: (PhoneUpdateStatus.Asked?) -> PhoneUpdateStatus) {
    lock.withLock {
      var s = make(asked)
      guard s != last || now - lastAt >= Self.rewriteEvery || now < lastAt else { return }
      let plain = s
      s.at = Int(now * 1000)
      guard let d = try? JSONEncoder().encode(s), (try? AtomicFile.write(d, to: path, mode: 0o600)) != nil else { return }
      last = plain
      lastAt = now
    }
  }
}

/// "Update Mac" on the phone: this app says what it runs and what is ready, and takes the owner's signed request for exactly that version.
/// Then it is the owner's Update now, with one difference: the phone says "when your agent has finished", so running work is waited for
/// (at most `quietCap`) and never cut off. An open setup window holds it too: whoever sits at the Mac did not press this. The health
/// check and the way back are the same as for every update.
extension AutoUpdater {
  func startPhoneLooks() {
    queue.async {
      guard self.phone.timer == nil, self.options.appVersion != nil else { return }
      self.phone.since = self.hooks.wall() * 1000
      self.readPhoneMark()
      self.phone.on = true
      let t = DispatchSource.makeTimerSource(queue: self.queue)
      t.schedule(deadline: .now(), repeating: PhoneUpdateBox.lookEvery)
      t.setEventHandler { [weak self] in self?.phoneLook() }
      self.phone.timer = t
      t.resume()
    }
  }

  func stopPhoneLooks() {
    phone.on = false
    phone.timer?.cancel()
    phone.timer = nil
  }

  /// Read back once, before the first look. No later than a time that could have been accepted by now, so a bad file or a clock set back
  /// cannot shut the owner's phone out for longer than the clocks may differ.
  private func readPhoneMark() {
    guard let ms = RestartProofCheck.readMark(FileManager.default.contents(atPath: dir + "/" + PhoneUpdateBox.markFile)) else { return }
    phone.markMs = max(phone.markMs, min(ms, phone.since + RestartProofCheck.maxFutureMs))
  }

  private func keepPhoneMark(_ ms: Double) {
    guard ms > phone.markMs else { return }
    phone.markMs = ms
    if (try? AtomicFile.write(RestartProofCheck.encodeMark(ms), to: dir + "/" + PhoneUpdateBox.markFile, mode: 0o600)) == nil {
      audit("phone_update_mark_write_failed", [:])  // it still holds for this run
    }
  }

  /// Only a phone request with uninterrupted quiet uses the phone timer for its two looks on each side of prepare.
  /// Any hold returns the whole attempt to the usual pace.
  var phoneDrivesUpdate: Bool {
    guard forced, !graceOver, !forcedThreads.byOwner, !forcedBounced, memoryWait == nil,
      forcedWait.looked == forcedWait.streak else { return false }
    switch phase {
    case .waiting, .final: return true
    default: return false
    }
  }

  func phoneLook() {
    takePhoneRequest()
    publishPhone()
    if phoneDrivesUpdate { tickLocked() }
  }

  /// On the updater's queue. Called at every change of the status too, so "updating" is written before the prepare holds the queue.
  func publishPhone() {
    guard phone.on, let installed = options.appVersion else { return }
    let now = hooks.wall()
    let (shown, skipped) = (status, skippedVersions())
    var waiting: String?
    switch phase {
    case .waiting(let r, _, _), .notice(let r, _, _): waiting = r.manifest.version
    default: break
    }
    let pending = shown == .idle ? readPending()?.version : nil
    phone.write(to: dir + "/" + PhoneUpdateStatus.fileName, now: now) {
      PhoneUpdateStatus.of(shown, installed: installed, skipped: skipped, now: now, asked: $0, waiting: waiting, pending: pending)
    }
  }

  /// Claimed by renaming, like check-now.json: one request is decided once, whatever it says.
  private func takePhoneRequest() {
    let path = dir + "/" + PhoneUpdateRequest.fileName
    let taken = dir + "/phone-request.taken"
    guard rename(path, taken) == 0 else { return }
    defer { try? FileManager.default.removeItem(atPath: taken) }
    guard let r = PhoneUpdateRequest.read(path: taken) else {
      return audit("phone_update_ignored", ["why": "not_a_request"])
    }
    let outcome = decidePhone(r)
    phone.answer(r.controlId, outcome)
    audit("phone_update", ["action": r.action.rawValue, "outcome": outcome.rawValue])
  }

  private func decidePhone(_ r: PhoneUpdateRequest) -> PhoneUpdateStatus.Outcome {
    let devices = options.talosHome + "/devices.json"
    let used = phone.used
    switch RestartProofCheck.verify(
      r.proof, controlId: r.controlId, action: r.action.rawValue, nowMs: hooks.wall() * 1000, launchedAtMs: phone.since,
      markMs: phone.markMs, pinnedKey: { DeviceKeys.pinnedKey($0, devicesPath: devices) }, isUsed: { used.contains($0) })
    {
    case .no(let step):
      audit("phone_update_proof_bad", ["step": step.rawValue])
      return .notYours
    case .outOfTime(let key, _, let why):
      phone.used.insert(key)
      switch why {
      case .beforeLaunch: return .justStarted
      case .skew, .beforeMark: return .clock
      case .unknownForm: return .notYours
      }
    case .ok(_, let key, let signedMs):
      phone.used.insert(key)
      keepPhoneMark(signedMs)
    }
    guard let version = r.signedVersion else { return .notReady }
    return r.action == .update ? updateFromPhone(version) : cancelFromPhone(version)
  }

  private func updateFromPhone(_ version: String) -> PhoneUpdateStatus.Outcome {
    guard skippedVersions()[version] == nil else { return .failedBefore }
    switch phase {
    case .waiting(let r, _, _), .notice(let r, _, _):
      guard r.manifest.version == version else { return .notReady }
      if forced { return .taken }
      let now = hooks.awake()
      forced = true
      forcedThreads = ForcedThreads(pressedAt: now)
      forcedWait = QuietWait(since: now)
      forcedOwner = hooks.ownerActivity()
      forcedWhySaid = nil
      graceStart = nil
      audit("update_now", ["version": version, "from": "phone"])
      phase = .waiting(r, QuietWait(since: r.readyAt), notBefore: now)  // a notice that was out is withdrawn: nothing has moved
      setStatus(.waitingForTurn(version: version))
      return .taken
    case .final(let r, _, _, _): return r.manifest.version == version ? .taken : .notReady
    case .applying: return .alreadyStarted
    case .idle: return .notReady
    }
  }

  /// Back to waiting by itself, and not before the usual postponement: a Cancel that let the update in a minute later would be none.
  private func cancelFromPhone(_ version: String) -> PhoneUpdateStatus.Outcome {
    switch phase {
    case .waiting(let r, _, _):
      guard forced, r.manifest.version == version else { return .notReady }
      forced = false
      audit("update_now_cancelled", ["version": version])
      phase = .waiting(r, QuietWait(since: r.readyAt), notBefore: hooks.awake() + options.postponeFor)
      setStatus(.ready(version: version))
      return .taken
    case .final, .applying: return .alreadyStarted
    case .notice, .idle: return .notReady
    }
  }
}
