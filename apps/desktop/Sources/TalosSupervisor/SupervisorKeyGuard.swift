import Foundation
import TalosDesktopCore

/// The one way a key goes to Main's pane (`KeyGuard`): the sender states what it means to press, the screen is read right before the key,
/// and the key goes only when the live screen is exactly that. Every key Main's supervisor sends passes here: the dev-warning auto-accept
/// (SupervisorDevChannels), the dev card and its popup (SupervisorDevCard) and the computer-use Escape (SupervisorComputerUse). A refusal is
/// in the log and comes back as `.refused`, which each caller treats as "no key went" and tells the owner through its own path.
/// What Main's key guard has said this run: the status-part shapes (each once per run) and its refusal run (`RefusalLog`).
struct KeyGuardState {
  var unknownShapesSeen = Set<String>()
  var refusedShapesSeen = Set<String>()
  var refusalLog = RefusalLog()
}

extension Supervisor {
  /// The episode of refusals is over (Main restarts): the run's closing line, if it had repeats.
  func endRefusalRun() {
    for say in keyGuardState.refusalLog.allowed() { audit(say.event, say.fields) }
  }

  func sendKey(_ intent: KeyGuard.Intent, _ send: (PtyHost) -> SendOutcome) -> SendOutcome {
    let rows = host.visibleRows()
    if let why = KeyGuard.refusal(rows, intent: intent) {
      // the reason's code only: the row under the box that was not a status row is screen text, which this log never holds
      // said once per change (RefusalLog): the same refusal tick after tick is counted and told when it ends
      for say in keyGuardState.refusalLog.refused(["session": "main", "intent": intent.name, "why": why.why]) { audit(say.event, say.fields) }
      // a part with no unknown part's shape, or a mode head not seen: its shape once per run (capture it and add it), never the text
      if why.why == "row_under_box" {
        for shape in KeyGuard.refusedStatusShapes(rows ?? []) where keyGuardState.refusedShapesSeen.insert(shape).inserted {
          audit("status_part_refused", ["session": "main", "shape": shape])
        }
        if let say = keyGuardState.refusalLog.partsText(KeyGuard.refusedStatusParts(rows ?? [])) { audit(say.event, say.fields) }
      }
      return .refused
    }
    for say in keyGuardState.refusalLog.allowed() { audit(say.event, say.fields) }
    // status parts Talos does not know under the box: each new shape once per run, as its shape only, never the text
    for shape in KeyGuard.unknownStatusShapes(rows ?? []) where keyGuardState.unknownShapesSeen.insert(shape).inserted {
      audit("status_part_unknown", ["session": "main", "shape": shape])
    }
    return send(host)
  }
}
