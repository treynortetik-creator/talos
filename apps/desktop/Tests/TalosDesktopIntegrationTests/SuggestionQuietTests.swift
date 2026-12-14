import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// Claude Code 2.1.346 draws its grey suggested prompt in an idle input box as one dim run, with no cursor cell (REAL capture,
/// `real-2.1.346-suggestion`, issue 1462). It is not the owner's text: the update-quiet check of Main and the restart-quiet check of a
/// worker must read the colours, or an idle session holds the update forever. The same screen with the text at normal intensity IS a draft.
/// A tmux shim answers `capture-pane` from two files (plain, and with colours for `-e`), so the real read paths run on a fixed screen.
enum SuggestionScreen {
  static let esc = "\u{1B}["
  /// The real capture, escape codes kept.
  static func escaped() throws -> String {
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    return try String(contentsOf: dir.appendingPathComponent("Fixtures/real-2.1.346-suggestion/idle-suggestion.ansi.txt"), encoding: .utf8)
  }
  /// The same screen with the text at normal intensity: the owner's draft.
  static func draft() throws -> String { try escaped().replacingOccurrences(of: esc + "2m", with: "") }
  static func plain(_ s: String) -> String { s.split(separator: "\n", omittingEmptySubsequences: false).map { InputBoxAttributes.stripEscapes(String($0)) }.joined(separator: "\n") }

  /// A tmux that prints `<dir>/plain` for a plain `capture-pane` and `<dir>/escaped` for one with `-e`, when the file exists. A capture
  /// joined to another command (`;`, the output-time read) goes to the real tmux. `list-clients` prints `<dir>/clients` when it exists
  /// (rows of "<last key, wall seconds> <session>"), so a test can attach a typing client without a terminal. The pane table (`list-panes -a`)
  /// fails, loses its output times or reports output far in the future (always "just now") while `listfail`, `noactivity` or `freshactivity` exists in `dir` (#1484).
  static func shim(dir: String, tmux: String) throws -> String {
    let path = dir + "/tmux-suggestion"
    try """
    #!/bin/bash
    all=" $* "
    case "$all" in
      *" list-panes -a "*)
        # the pane table, spoilt on request: `listfail` fails it (`listfailonce`: the next read only), `noactivity` blanks every output time, `freshactivity` says "output just now"
        if [ -f '\(dir)/listfail' ]; then exit 1; fi
        if [ -f '\(dir)/listfailonce' ]; then mv '\(dir)/listfailonce' '\(dir)/listfailonce.used'; exit 1; fi
        if [ -f '\(dir)/noactivity' ]; then '\(tmux)' "$@" | awk -F'|' -v OFS='|' '{ $6=""; print }'; exit 0; fi
        if [ -f '\(dir)/freshactivity' ]; then '\(tmux)' "$@" | awk -F'|' -v OFS='|' -v n=9999999999 '{ $6=n; print }'; exit 0; fi ;;
      *" list-clients "*)
        if [ -f '\(dir)/clients' ]; then cat '\(dir)/clients'; exit 0; fi ;;
      *" capture-pane "*)
        case "$all" in *" ; "*)
          if [ -f '\(dir)/freshactivity' ]; then out=$('\(tmux)' "$@"); printf '%s\\n' "${out%$'\\n'*}"; echo 9999999999; exit 0; fi ;; *)
          f='\(dir)/plain'; case "$all" in *" -e "*) f='\(dir)/escaped' ;; esac
          if [ -f "$f" ]; then cat "$f"; exit 0; fi ;;
        esac ;;
    esac
    exec '\(tmux)' "$@"
    """.write(toFile: path, atomically: true, encoding: .utf8)
    chmod(path, 0o755)
    return path
  }
  static func show(_ screen: String, in dir: String) throws {
    try screen.write(toFile: dir + "/escaped", atomically: true, encoding: .utf8)
    try plain(screen).write(toFile: dir + "/plain", atomically: true, encoding: .utf8)
  }
}

@Suite("Suggested prompt is not a draft (update quiet)", .serialized, .enabled(if: Rig.hasTmux))
struct SuggestionQuietTests {
  @Test func mainsQuietLookReadsTheSuggestionAsNoDraftAndADraftAsOne() throws {
    let r = try Rig(.tmux, scenario: "main-sign-in-spell.sh", env: ["FAKE_FS_START": "ready"])
    defer { r.teardown() }
    r.tmuxBin = try SuggestionScreen.shim(dir: r.stateDir, tmux: Rig.tmuxPath!)
    r.makeSupervisor()
    r.start()
    func look() -> [UpdateWaitReason] { r.sup.autoUpdateLook(busyWindow: 0).notQuiet }
    func isRunning() -> Bool { !look().contains { if case .mainPhase = $0 { return true } else { return false } } }
    #expect(r.wait(25) { isRunning() }, "Main never ran: \(look())")
    let screen = try SuggestionScreen.escaped()
    try SuggestionScreen.show(screen, in: r.stateDir)
    #expect(r.host.visibleRows() == TmuxCommands.parseCapture(SuggestionScreen.plain(screen)), "control: the shim shows the fixture")
    #expect(!look().contains(.mainDraft), "a grey suggestion is not a draft: \(look())")
    #expect(!look().contains(.mainUnreadable), "\(look())")
    try SuggestionScreen.show(try SuggestionScreen.draft(), in: r.stateDir)
    #expect(look().contains(.mainDraft), "the same words at normal intensity are a draft: \(look())")
  }

  @Test func aWorkersRestartQuietReadsTheSuggestionAsNoDraftAndADraftAsOne() throws {
    let r = try WorkerRig()
    defer { r.teardown() }
    r.tmuxBin = try SuggestionScreen.shim(dir: r.root, tmux: Rig.tmuxPath!)
    try r.status(governor: "ok")
    r.updatingManager(release: UpdateBox("r1"), lines: UpdateBox<[String]>([]))
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(10) { r.liveCount("trip") == 1 }, "\(r.why("trip"))")
    let quiet = { r.mgr.queue.sync { r.mgr.updateQuiet("trip") } }
    #expect(r.wait(10) { quiet() }, "control: quiet before the screen is set")
    try SuggestionScreen.show(try SuggestionScreen.escaped(), in: r.root)
    #expect(r.wait(5) { quiet() }, "a grey suggestion is not a draft")
    try SuggestionScreen.show(try SuggestionScreen.draft(), in: r.root)
    #expect(r.wait(5) { !quiet() }, "the same words at normal intensity are a draft")
  }

  /// The launch catch-up's quiet look is the real one of Main: with Main showing the grey suggestion it goes on; with the same words as a
  /// draft it waits.
  @Test func theCatchUpGoesOnOverTheSuggestionAndWaitsOverADraft() throws {
    let main = try Rig(.tmux, scenario: "main-sign-in-spell.sh", env: ["FAKE_FS_START": "ready"])
    defer { main.teardown() }
    main.tmuxBin = try SuggestionScreen.shim(dir: main.stateDir, tmux: Rig.tmuxPath!)
    main.makeSupervisor()
    main.start()
    func isRunning() -> Bool { !main.sup.autoUpdateLook(busyWindow: 0).notQuiet.contains { if case .mainPhase = $0 { return true } else { return false } } }
    #expect(main.wait(25) { isRunning() }, "Main never ran")
    let look: @Sendable () -> [String] = { [sup = main.sup] in sup.autoUpdateLook(busyWindow: 0).notQuiet.map(\.logToken) }
    try SuggestionScreen.show(try SuggestionScreen.draft(), in: main.stateDir)
    let held = try AutoUpdaterTests.Rig()
    Self.driveCatchUp(held, look: look)
    #expect(held.head() == held.a, "a draft holds the catch-up: \(look())")
    try SuggestionScreen.show(try SuggestionScreen.escaped(), in: main.stateDir)
    let free = try AutoUpdaterTests.Rig()
    Self.driveCatchUp(free, look: look)
    #expect(free.head() == free.b && free.restartsOnto.get() == [free.b], "the suggestion does not: \(look()) \(free.audit())")
  }

  static func driveCatchUp(_ r: AutoUpdaterTests.Rig, look: @escaping @Sendable () -> [String]) {
    AutoUpdaterCatchupTests.drive(r, AutoUpdaterCatchupTests.launch(r, commit: r.b, hooks: { $0.look = look }), max: 8)
  }
}
