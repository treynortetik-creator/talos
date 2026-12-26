import Foundation
import TalosDesktopCore

extension Supervisor {
  /// Takes what the bridge left in `desktop-session-handoff.json` (docs/desktop-settings-handoff.md) and applies it on the supervisor's queue, so it
  /// never overlaps a save of desktop.json: Main's new id on the SDK reaches the one config the app writes, and a later save of any setting
  /// carries it. Not with an unreadable desktop.json: the file waits where it is. `then` runs on the queue when the look is done, with whether a file was taken (applied or discarded).
  ///
  /// What is kept and what is thrown away:
  /// - a file that does not fit the contract is deleted and audited (`session_handoff_bad`), never applied;
  /// - with a pane running on another id (Main on the CLI) the file is deleted (`session_handoff_stale`, reason `pane_live`): only the SDK host
  ///   writes it, so one seen while a pane hosts Main is old, and keeping it would roll Main back when the pane stops;
  /// - a file written before the later of this run's last applied file's `at` and the pane's last adopt time is deleted (reason `older`). The
  ///   times live in memory: after an app restart a file written before the restart is judged by nothing and is applied;
  /// - the id already in use changes nothing but `conversation_seen`, with no audit line.
  public func applySessionHandoff(talosHome: String, then: (@Sendable (Bool) -> Void)? = nil) {
    q.async {
      var took = false
      defer { then?(took) }
      guard !self.configUnreadable else { return }
      took = DesktopSessionHandoff.consume(talosHome: talosHome) { taken in
        switch taken {
        case .bad: self.audit("session_handoff_bad", [:])
        case .handoff(let h): self.apply(h)
        }
      }
    }
  }

  private func apply(_ h: DesktopSessionHandoff.Handoff) {
    if let l = launch, l.sessionId != h.id {
      audit("session_handoff_stale", ["reason": "pane_live", "id": h.id])
      return
    }
    // `at` parsed when the file was read (a file whose `at` does not parse is bad), so the fallback is never taken.
    let atMs = (ISOTime.parse(h.at) ?? 0) * 1000
    if let newest = [lastHandoffAtMs, lastPaneAdoptedMs].compactMap({ $0 }).max(), atMs < newest {
      audit("session_handoff_stale", ["reason": "older", "id": h.id])
      return
    }
    lastHandoffAtMs = atMs
    if h.id == config.session.id {
      guard config.session.conversationSeen != h.conversationSeen else { return }
      config.session.conversationSeen = h.conversationSeen
      saveConfig()
      return
    }
    adoptSessionId(h.id, replacing: config.session.id, keepConfirm: false, marksHost: launch != nil, handoff: h)
  }
}
