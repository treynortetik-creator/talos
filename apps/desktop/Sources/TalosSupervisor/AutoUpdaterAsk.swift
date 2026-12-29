import Foundation
import TalosDesktopCore

/// The ways a check or an update is asked for from outside the timer: "Check for Updates", "Update now", and the request file that
/// `talos-app update` leaves.
extension AutoUpdater {
  /// "Check for Updates": one check now, whatever the clock says. A second ask while one is queued or running is the same ask.
  public func checkNow() {
    let take = manualBusy.withLock { () -> Bool in
      if manualPending { return false }
      manualPending = true
      return true
    }
    guard take else { return }
    ownerAsk {
      self.manualCheckLocked(manual: true)
      self.manualBusy.withLock { self.manualPending = false }
    }
  }

  /// Left by "Update now" so the new app opens the update window again and shows the restart and the end.
  public var ownerAskedPath: String { dir + "/owner-asked" }

  /// "Update now": the owner asked for the downloaded release without the 2-hour wait and the 2-minute notice. It does NOT go in while a
  /// turn runs or the owner types: until that ends nothing moves (the code folder stays on the old commit under the old app), and then
  /// the same 2 quiet looks in a row as the automatic path, the prepare and the swap follow together. After 2 hours of waiting it gives up
  /// with nothing moved. The app's own health is not asked first (`ownerSkipsHealth`); the check the new app passes after the swap is not skipped.
  public func updateNow() {
    queue.async {
      guard !self.isRetired else { return }
      switch self.phase {
      case .waiting where self.forced && self.memoryWait == nil && self.forcedThreads.byOwner:
        return  // already asked: a second press (the window's Install again) never restarts the thread wait
      case .waiting(let r, _, _), .notice(let r, _, _):
        let now = self.hooks.awake()
        self.once = true  // the press is the yes for this release, also when automatic updates were switched off just before it
        self.forced = true
        self.memoryWait = nil
        self.forcedThreads = ForcedThreads()
        self.forcedThreads.skip = true  // #1827: Restart now only skips the grace window
        self.forcedThreads.byOwner = true
        self.graceOver = true
        self.forcedWait = QuietWait(since: now)
        self.forcedOwner = self.hooks.ownerActivity()
        self.forcedWhySaid = nil
        try? FileManager.default.createDirectory(atPath: self.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? Data().write(to: URL(fileURLWithPath: self.ownerAskedPath))
        self.audit("update_now", ["version": r.manifest.version])
        self.phase = .waiting(r, QuietWait(since: r.readyAt), notBefore: now)  // a notice that was out is withdrawn: nothing has moved
        self.setStatus(.waitingForTurn(version: r.manifest.version))
      case .final:
        if !self.forced {  // the automatic path already moved the folder: it goes on with its own looks (a second press changes nothing)
          self.forced = true
          self.graceOver = true
          self.forcedThreads = ForcedThreads()
          self.forcedThreads.skip = true
        }
        self.forcedThreads.byOwner = true
      default:
        return
      }
      if self.timer == nil, self.forcedTimer == nil {
        let t = DispatchSource.makeTimerSource(queue: self.queue)
        t.schedule(deadline: .now() + self.options.quietPoll, repeating: self.options.quietPoll)
        t.setEventHandler { [weak self] in self?.forcedTimerTick() }
        self.forcedTimer = t
        t.resume()
      }
      self.tickLocked()
    }
  }

  /// `talos-app update` leaves `check-now.json` in the update folder. One look: the file is claimed by renaming it (a second look, or a
  /// second Talos, finds nothing), read only if it is a small file of the owner's own, and removed whatever it says. True: do the check.
  func claimCheckNow() -> Bool {
    let path = dir + "/" + CheckNowRequest.fileName
    var st = stat()
    guard lstat(path, &st) == 0 else { return false }
    let taken = dir + "/check-now.taken"
    try? FileManager.default.removeItem(atPath: taken)
    guard rename(path, taken) == 0 else { return false }
    defer { try? FileManager.default.removeItem(atPath: taken) }
    guard (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == getuid(), st.st_size <= off_t(CheckNowRequest.maxBytes) else {
      audit("check_now_ignored", ["why": "not a small file of the owner's own"])
      return false
    }
    guard let d = FileManager.default.contents(atPath: taken) else { return false }
    switch CheckNowRequest.evaluate(d, now: hooks.wall()) {
    case .check:
      audit("check_now")
      return true
    case .ignore(let why):
      audit("check_now_ignored", ["why": why.rawValue])
      return false
    }
  }
}
