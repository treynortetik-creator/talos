import Foundation
import TalosDesktopCore

/// An attempt waiting for memory: since when (awake), and which of the three steps is next.
struct MemoryWait {
  var since: Double
  var step = 0
}

/// #2115: before an update installs on a Mac that is short of memory, Talos frees what it holds itself, one step a look, and checks again
/// after each: idle thread sessions, its own browser, test and build processes its ended sessions left. Then it waits, up to
/// `UpdateMemory.waitLimit`, and puts the update off. On the owner's own press, or held too long (`heldDue`), it goes in anyway. A reading
/// that fails never holds anything. The launch catch-up and its Finish update ask the same (`catchupMemoryAllows`).
extension AutoUpdater {
  /// When memory first held an update back (wall seconds), and the app version it held. It outlives the app and counts on across the
  /// releases that wait, or a Mac short of memory would never update while they come daily. It goes when an install really starts.
  var memoryHeldPath: String { dir + "/memory-held.json" }

  /// The owner pressed Update now (the grace window sets `forced` too).
  var ownerPressed: Bool { forced && forcedThreads.byOwner }

  /// `phase` is one no attempt goes on from: idle, or put off until later.
  var attemptEnded: Bool {
    switch phase {
    case .idle: return true
    case .waiting(_, _, let notBefore): return notBefore > hooks.awake()
    default: return false
    }
  }

  private func memoryShort() -> Int? { hooks.freeMemory().flatMap { $0 < UpdateMemory.floor ? $0 : nil } }

  private func firstHeld() -> Double? {
    let saved = FileManager.default.contents(atPath: memoryHeldPath)
      .flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }
      .flatMap { $0["app"] as? String == options.appVersion ? ($0["since"] as? NSNumber)?.doubleValue : nil }
    return saved ?? memoryFirstHeld
  }

  /// Keeps the first time; one in the future (the clock was set back) starts again from now.
  private func noteHeld() {
    let now = hooks.wall()
    if let since = firstHeld(), since <= now { return }
    memoryFirstHeld = now
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    guard let d = try? JSONSerialization.data(withJSONObject: ["since": now, "app": options.appVersion ?? ""]) else { return }
    do { try AtomicFile.write(d, to: memoryHeldPath, mode: 0o600) } catch { audit("memory_held_not_written") }
  }

  /// Held a day, it goes in short of memory at night (1 to 5, local time) while no agent works. Held two days, at any hour: a Mac that
  /// sleeps every night still gets the update.
  private func heldDue() -> Bool {
    guard let since = firstHeld() else { return false }
    let now = hooks.wall(), held = now - since
    if held >= 2 * UpdateMemory.holdLimit { return true }
    let night = (1..<5).contains(Calendar.current.component(.hour, from: Date(timeIntervalSince1970: now)))
    // unsent text alone is no work: the draft has its own rule
    return held >= UpdateMemory.holdLimit && night && !hooks.helperBusy()
      && hooks.look().allSatisfy { $0 == UpdateWaitReason.mainDraft.logToken }
  }

  func forgetMemoryHold() {
    memoryFirstHeld = nil
    try? FileManager.default.removeItem(atPath: memoryHeldPath)
  }

  private func memoryStep(_ n: Int, _ checkout: String) {
    switch n {
    case 0: hooks.parkIdleThreads()
    case 1:
      // closing it loses an agent's tabs, forms and logins. `look` does not see every SDK turn; `helperBusy` does
      guard hooks.look().isEmpty && !hooks.helperBusy() else { return audit("memory_browser_kept") }
      hooks.restBrowser()
      browserRests = true
    case 2: hooks.stopStrayBuilds(checkout)
    default: return
    }
    audit("memory_step", ["n": "\(n + 1)"])
  }

  /// The update was put off: a schedule or a thread must find the browser this attempt closed.
  func browserBack() {
    guard browserRests else { return }
    browserRests = false
    hooks.wakeBrowser()
  }

  /// No wait: what can be freed is freed, and it goes in.
  private func memoryOverride(_ version: String, _ checkout: String, pressed: Bool, free: Int) {
    for n in 0..<3 { memoryStep(n, checkout) }
    audit("memory_override", ["version": version, "why": pressed ? "update_now" : "held_a_day", "free": "\(free)"])
  }

  private func memoryWaits(_ version: String, free: Int) {
    noteHeld()
    audit("memory_wait", ["version": version, "free": "\(free)"])
    sayOnce(version + "|memory_wait", UpdateMemory.waitingLine(version))
  }

  /// The one line when an update that memory held back goes on. `anyway`: memory is still short.
  func sayMemoryGoesOn(_ version: String, anyway: Bool) {
    if anyway { return sayOnce(version + "|memory_on", UpdateMemory.anywayLine) }
    let said = FileManager.default.contents(atPath: saidPath).flatMap { (try? JSONSerialization.jsonObject(with: $0)) as? [String: Any] }
    if said?[version + "|memory_wait"] != nil { sayOnce(version + "|memory_on", UpdateMemory.goesOnLine(version)) }
  }

  /// Asked before anything is announced, and again before anything moves. False: this attempt waits (the phase and the window say so).
  func memoryAllows(_ ready: Ready) -> Bool {
    if memoryGo { return true }  // decided when this attempt was announced: 5:00 may have passed since
    guard let free = memoryShort() else {
      memoryWait = nil
      return true
    }
    if ownerPressed || heldDue() {
      memoryGo = true
      memoryOverride(ready.manifest.version, ready.checkout, pressed: ownerPressed, free: free)
      memoryWait = nil
      return true
    }
    if memoryWait == nil {
      memoryWait = MemoryWait(since: hooks.awake())
      memoryWaits(ready.manifest.version, free: free)
    }
    memoryNext(ready)
    return false
  }

  /// A look while an attempt waits for memory.
  func memoryLook(_ ready: Ready, now: Double) {
    guard let wait = memoryWait else { return }
    if memoryShort() == nil || heldDue() {  // the usual rules take it from the next look (quiet, the notice, the gate)
      memoryWait = nil
      gateWhy = nil
      audit("memory_wait_over", ["version": ready.manifest.version])
      return
    }
    guard now - wait.since >= UpdateMemory.waitLimit else { return memoryNext(ready) }
    memoryWait = nil
    forced = false
    audit("postponed", ["version": ready.manifest.version, "why": UpdateWaitReason.memoryLow.logToken])
    gateWhy = UpdateMemory.laterWhy
    sayPostponed(ready, why: UpdateMemory.laterWhy)
    phase = .waiting(ready, QuietWait(since: ready.readyAt), notBefore: now + options.postponeFor)
  }

  private func memoryNext(_ ready: Ready) {
    let step = memoryWait?.step ?? 0
    memoryStep(step, ready.checkout)
    memoryWait?.step = step + 1
    gateWhy = UpdateMemory.waitingWhy
    sayPostponed(ready, why: UpdateMemory.waitingWhy)
    phase = .waiting(ready, QuietWait(since: ready.readyAt), notBefore: hooks.awake())
  }

  /// The same look for the launch catch-up, asked once a look is quiet. A no is one more reason to wait, so its own limits hold. The
  /// owner's Finish update is a press like Update now. A run whose code has moved already only restarts: nothing holds it.
  func catchupMemoryAllows(_ run: inout CatchupRun) -> Bool {
    guard !run.resumed, !run.memoryGo, let free = memoryShort() else { return true }
    let version = options.appVersion ?? ""
    if run.byOwner || heldDue() {
      run.memoryGo = true
      memoryOverride(version, run.checkout, pressed: run.byOwner, free: free)
      return true
    }
    if run.memoryStep == 0 { memoryWaits(version, free: free) }
    memoryStep(run.memoryStep, run.checkout)
    run.memoryStep += 1
    return false
  }
}
