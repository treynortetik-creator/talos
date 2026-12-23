// Ported from t3code apps/web/src/components/desktopUpdate.toast.tsx, commit 6e864a17b24898fb91aee5dcb0ef145659c26111, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// From openDesktopUpdateReleaseNotes: open the page in the browser, and say so when that did not work.
import AppKit
import SwiftUI
import TalosDesktopCore

/// The notes of the newest release whose signature passed, and opening them. Reading them changes nothing about the update.
@MainActor
final class ReleaseNotesCenter: ObservableObject {
  @Published var known: ReleaseNotes? {
    didSet { if known != oldValue { forget() } }
  }
  /// Why the notes could not be shown, in plain words; nil when nothing went wrong. Only about the button on screen now (`forget`).
  @Published private(set) var problem: String?
  private var opening = false
  /// Which press an answer belongs to: one that was forgotten meanwhile is dropped.
  private var press = 0
  /// Tests replace these two: neither the network nor the browser is touched.
  var isMissing: @Sendable (URL) async -> Bool = { await ReleaseNotesCenter.pageIsMissing($0) }
  var openURL: (URL) -> Bool = { NSWorkspace.shared.open($0) }

  func open(_ notes: ReleaseNotes) async {
    guard !opening, known == notes, let url = notes.url else { return }
    problem = nil
    opening = true
    press += 1
    let mine = press
    let missing = await isMissing(url)
    // the button this was pressed on is gone, or stands for another release now: no page and no message
    guard mine == press else { return }
    opening = false
    if missing {
      problem = ReleaseNotesCopy.missing(notes.version)
    } else if !openURL(url) {
      problem = ReleaseNotesCopy.noBrowser
    }
  }

  /// The window names `s` now: when that leaves no button for the known notes, what the button was doing goes with it.
  func windowNames(_ s: UpdateStatus) {
    if ReleaseNotes.offered(known, for: s) == nil { forget() }
  }

  /// The button went away (the window closed, the update moved on, a newer release came): its message goes, and so does a lookup still
  /// running, so neither turns up later on another button or in a window opened again.
  func forget() {
    press += 1
    opening = false
    if problem != nil { problem = nil }
  }

  func dismissProblem() { problem = nil }

  /// True only when the site itself says there is no such page. No answer is not a "no": the browser opens and says what is wrong.
  nonisolated static func pageIsMissing(_ url: URL) async -> Bool {
    var r = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)
    r.httpMethod = "HEAD"
    guard let (_, answer) = try? await URLSession.shared.data(for: r), let http = answer as? HTTPURLResponse else { return false }
    return http.statusCode == 404 || http.statusCode == 410
  }
}

/// "What's new" in the update window, shown only while the update it names has notes. Command-I presses it, so it needs no mouse; it is not
/// the default button, and Return still does nothing.
struct ReleaseNotesButton: View {
  @ObservedObject var center: ReleaseNotesCenter
  var status: UpdateStatus

  var body: some View {
    if let notes = ReleaseNotes.offered(center.known, for: status) {
      UpdateTextButton(title: ReleaseNotesCopy.button, commandKey: "i") { Task { await center.open(notes) } }
        .help(ReleaseNotesCopy.tip)
        .alert(
          ReleaseNotesCopy.problemTitle,
          isPresented: Binding(get: { center.problem != nil }, set: { if !$0 { center.dismissProblem() } })
        ) {
          Button("OK") {}
        } message: {
          Text(center.problem ?? "")
        }
    }
  }
}
