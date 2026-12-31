import Foundation
import TalosDesktopCore

/// Option C: the wake files the hub writes for a thread (`workers/<id>/wake`) and what each one asks of the worker. Split out of
/// `WorkerManager` to keep that file under the size limit; behaviour unchanged.
extension WorkerManager {
  /// The wakes block of a tick, one named step per call: a stall report then says which call the tick sat in (`wakes.look`,
  /// `wakes.apply.park`, `wakes.retryHeld`, ...). Step names are fixed words, never an id, a path or text from a file.
  func wakesRound(settings: DedicatedSettings?, fresh: Bool, now t: Double) {
    guard let settings else { return }
    wakeStep("sdkHandover")
    handOverToSdk(settings, now: t)  // a pane that has ended for the runner's thread (the panes advanced just before)
    takeFromSdk(settings, now: t)  // what the runner handed back: before any wake can start the thread
    wakeStep("freeFolderClaims")
    freeFolderClaims(settings, now: t)  // before a pointer owed to a failed thread is dropped for it
    wakeStep("reviveOwed")
    reviveOwed(settings: settings, now: t)
    takeWakes(settings: settings, now: t)
    wakeStep("publish")
    publish()
    wakeStep("retryHeld")
    retryHeld(settings: settings, now: t)
    wakeStep("enforceCap")
    enforceCap(settings: settings, now: t)
    wakeStep("checkLaunchChanges")
    checkLaunchChanges(settings: settings, now: t)
    wakeStep("updateRestartTick")
    updateRestartTick(settings: settings, fresh: fresh)
    wakeStep("retryMainSettingsNotes")
    retryMainSettingsNotes()
  }

  /// The tick is now in `wakes.<call>`. `stepHook` (tests only) runs right after, inside that step.
  func wakeStep(_ call: String) {
    watch.step("wakes." + call, at: awake())
    stepHook?("wakes." + call)
  }

  func takeWakes(settings: DedicatedSettings, now t: Double) {
    wakeStep("look")
    let base = options.talosHome + "/workers"
    guard let ids = try? FileManager.default.contentsOfDirectory(atPath: base) else { return }
    for id in ids.sorted() where WorkerSpec.isThreadId(id) {
      if settings.sdkThreads[id] != nil {
        takeSwitchingWake(id, now: t)
        continue  // the runner's: its other files stay for it, never taken here
      }
      // the hub's nudge carries nothing: taken once and deleted whatever the thread is, and only a look follows, when the thread may be touched
      let nudged = takeLookFile(id)
      // a thread whose saved entry could not be read is never started under a new id: its wake waits for the file to be fixed
      guard rt[id]?.adoptPending != true else { continue }
      if unreadableKept[id] != nil {
        if FileManager.default.fileExists(atPath: base + "/" + id + "/wake") { refuseSetAside(id) }
        continue
      }
      wakeStep("look")
      if nudged { lookAtPane(id, settings, why: .nudge, now: t) }
      guard let w = takeWakeFile(id) else { continue }
      guard let s = settings.threads[id] else { continue }  // not dedicated (any more): the hub won't route to it
      if rt[id] == nil { rt[id] = Runtime(entry: .init(threadId: id, cwd: s.cwd ?? options.agentDir, model: s.model)) }
      wakeStep("apply." + w.action)  // the decoder refuses any action outside `WakeFile.actions`
      perform(w.action, reason: w.reason, id, s, settings, t, wakeAt: ISOTime.parse(w.at))
    }
  }

  /// Taken atomically: a rewrite by the hub lands in a new file. nil: none, or one that is not this thread's.
  private func takeWakeFile(_ id: String) -> WakeFile? {
    let wake = options.talosHome + "/workers/" + id + "/wake"
    let taken = wake + ".taken"
    guard rename(wake, taken) == 0 else { return nil }
    let data = FileManager.default.contents(atPath: taken)
    unlink(taken)
    guard let data, let w = WakeFile.decode(data), w.thread_id == id else { return nil }
    return w
  }

  /// While a switch to the SDK waits (a job, a draft), a new message is still the pane's: the runner leaves its wake here (the bridge's
  /// `paneTakesMessage`). Looked at first: any other request, and once the pane is on its way out the message too, stays for the runner.
  private func takeSwitchingWake(_ id: String, now t: Double) {
    guard let r = rt[id], !r.adoptPending, WorkersFile.liveStates.contains(r.entry.state) else { return }
    let wake = options.talosHome + "/workers/" + id + "/wake"
    guard let data = FileManager.default.contents(atPath: wake), WakeFile.decode(data)?.action == "pointer" else { return }
    guard let w = takeWakeFile(id), w.action == "pointer" else { return }
    let at = ISOTime.parse(w.at)
    if let at, t - at > PointerTyper.longestClaim { return }
    oweFromWake(id, cold: r.entry.state == "starting", now: t, wakeAt: at)
    dirty = true
  }

  func perform(
    _ action: String, reason: String, _ id: String, _ s: ThreadSessionSettings, _ settings: DedicatedSettings, _ t: Double,
    wakeAt: Double? = nil
  ) {
    // before anything else is done with the thread: a pane that is its own live session is taken as it is, so a start never stops it
    // and a failed entry does not drop the pointer (WorkerLook.swift)
    if action != "park" {
      lookedInPerform = id
      lookAtPane(id, settings, why: .wake, now: t)
    }
    defer { lookedInPerform = nil }
    if action == "pointer" { freeFolderClaim(id, settings, now: t) }  // a pointer for a failed thread asks first whether its folder is free
    let state = rt[id]?.entry.state ?? "off"
    let resting = state == "off" || state == "parked"
    let leaving = state == "parking" || state == "stopping"
    let resume = rt[id]?.entry.session_id != nil
    switch action {
    case "pointer":
      if state == "failed" { return }  // main answers; [Start fresh] or the settings sheet clears it
      let cold = state != "live" && state != "busy"
      // a wake that waited longer than any message waits for its claim (the app was closed): the hub has parked every message it names
      // for the owner's choice (never to Main by itself), so nothing starts; a fresh wake for the same ids is typed. Not the 600/180 s deadline: a hand-off waits 15 minutes, and the wake does not say which it holds.
      if let at = wakeAt, t - at > PointerTyper.longestClaim { return }
      oweFromWake(id, cold: cold, now: t, wakeAt: wakeAt)
      if resting { requestStart(id, s, resume: resume, settings, t) }
    case "park":
      if WorkersFile.liveStates.contains(state) {
        requestPark(id, reason: reason == "governor" ? "governor" : "control", byOwner: reason == "control")
      } else if state == "stopping", reason == "control" {
        armStopLimit(id)  // a tap can rescue a governor's stop
      }
    case "resume":
      if leaving {
        rt[id]?.afterPark = action
      } else if resting {
        requestStart(id, s, resume: resume, settings, t)
        noteHeldControl(id, action)
      }
    case "restart", "fresh":
      // "park, then resume" (spec 6.4): never through a running turn
      if WorkersFile.liveStates.contains(state) {
        rt[id]?.afterPark = action
        requestPark(id, reason: "control", byOwner: true)
      } else if leaving {
        rt[id]?.afterPark = action
        if state == "stopping" { armStopLimit(id) }
      } else {
        if action == "fresh", var r = rt[id] {
          r.entry.retireSessionId()
          r.entry.state = "off"
          r.restartTimes = []
          r.entry.restarts = []
          rt[id] = r
        }
        rt[id]?.entry.error = nil
        if rt[id]?.entry.state == "failed" { rt[id]?.entry.state = "parked" }
        requestStart(id, s, resume: action == "restart" && resume, settings, t)
        noteHeldControl(id, action)
      }
    default:
      return
    }
    dirty = true
  }
}
