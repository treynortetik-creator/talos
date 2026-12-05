import Foundation

/// argv builders and output parsers for tmux (DESKTOP-SPEC 4.6). Nothing here launches a process. Every command names
/// our own socket (`-L`) and config (`-f`), so the owner's tmux servers and `~/.tmux.conf` are never involved.
/// Pane commands target the supervised pane by its stable id (`%N`, read when the pane is created), never "the
/// session's active pane": a second pane split in a viewer must not blind the supervisor or receive its keys
/// (D1-REVIEW finding 1). Session commands use `=name` (exact match; tmux otherwise prefix-matches names).
public struct TmuxCommands: Equatable, Sendable {
  public var tmux: String
  public var socket: String
  public var configPath: String
  public var session: String
  /// The supervised pane (`%N`). nil only before the pane exists; then pane commands fall back to `=name:`.
  public var paneId: String?

  public static let defaultSocket = "talos"
  public static let mainSession = "agent"
  public static let minimumVersion = (3, 2)

  public init(tmux: String, socket: String = defaultSocket, configPath: String, session: String = mainSession) {
    self.tmux = tmux
    self.socket = socket
    self.configPath = configPath
    self.session = session
  }

  /// A session name tmux can always target exactly: ASCII letters, digits, `_` and `-`, starting with a letter, at most
  /// 40 characters. tmux accepts `a.b` or `a:b` as names but can't target them (D1-REVIEW finding 2), and `%`/`@`/`$`
  /// prefixes mean pane/window/session ids. Option C uses `t-<thread_id>` (ids `^[a-z][a-z0-9_]{0,31}$`).
  public static func isValidSessionName(_ s: String) -> Bool {
    guard let first = s.first, first.isASCII, first.isLetter, s.count <= 40 else { return false }
    return s.allSatisfy { ($0.isASCII && ($0.isLetter || $0.isNumber)) || $0 == "_" || $0 == "-" }
  }

  public var hasValidSessionName: Bool { Self.isValidSessionName(session) }

  /// A pane id as tmux prints it: `%` then digits.
  public static func isPaneId(_ s: String) -> Bool {
    s.count >= 2 && s.first == "%" && s.dropFirst().allSatisfy { $0.isASCII && $0.isNumber }
  }

  public func withPane(_ id: String?) -> TmuxCommands {
    var c = self
    c.paneId = id.flatMap { Self.isPaneId($0) ? $0 : nil }
    return c
  }

  var base: [String] { [tmux, "-L", socket, "-f", configPath] }
  public var sessionTarget: String { "=\(session)" }
  public var paneTarget: String { paneId ?? "=\(session):" }

  /// tmux ends a command at an argv element that ends in `;` (or is just `;`) and starts the next command after it, so an
  /// agent argument like `be brief;` ran nothing ("unknown command") and the rest of the list was read as commands. One
  /// backslash before that last `;` is removed by tmux and the element arrives as typed (OBSERVED, tmux 3.8, private socket:
  /// `be brief;`, `;`, `a;;`, `$HOME;` and one ending in a backslash and `;` all arrive exactly; `;` inside an element is
  /// left alone). Every element a user can influence goes through this: the agent's argv, the folder, typed text.
  /// The `;` that separates two commands of one list (respawn then clear-history, if-shell then send-keys) is NOT passed here.
  public static func literalArg(_ element: String) -> String {
    guard element.hasSuffix(";") else { return element }
    return String(element.dropLast()) + "\\;"
  }

  public static func version() -> [String] { ["-V"] }

  /// `tmux 3.8`, `tmux 3.3a`, `tmux next-3.6` → (3, 8). nil when unreadable.
  public static func parseVersion(_ out: String) -> (Int, Int)? {
    guard let tok = out.split(separator: " ").dropFirst().first else { return nil }
    let digits = tok.drop { !$0.isNumber }
    let parts = digits.split(separator: ".")
    guard parts.count >= 2, let major = Int(parts[0]) else { return nil }
    let minor = Int(parts[1].prefix { $0.isNumber }) ?? 0
    return (major, minor)
  }

  public static func versionIsSupported(_ out: String) -> Bool {
    guard let v = parseVersion(out) else { return false }
    return v.0 > minimumVersion.0 || (v.0 == minimumVersion.0 && v.1 >= minimumVersion.1)
  }

  /// Ends this socket's server (and the agent in it). Only the owner's "Reset and start" sends it.
  public func killServer() -> [String] { base + ["kill-server"] }

  /// Whether an argv (`base` + subcommand ...) only asks tmux something: it changes nothing a pane shows. Anything else, `send-keys`,
  /// `if-shell`, `new-session`, `kill-session`, `respawn-pane`, `set-option`, is not.
  public static func isRead(_ argv: [String]) -> Bool {
    guard argv.count > 5 else { return false }
    return ["display-message", "capture-pane", "list-panes", "list-clients", "has-session", "show-options"].contains(argv[5])
  }

  public func hasSession() -> [String] { base + ["has-session", "-t", sessionTarget] }

  /// tmux expands `-c` as a format, so a folder literally named `#{l:..}` would run somewhere else than the one checked.
  /// `##` is a literal `#`.
  public static func literalPath(_ path: String) -> String { path.replacingOccurrences(of: "#", with: "##") }

  /// No pane command takes an environment: a pane runs `LaunchFile.tmuxArgv`, and its variables are in that file. `-e` would
  /// put every value in tmux's argv, where `ps` shows it, and on a server's first session in the server's global environment.
  public func newSession(argv: [String], cwd: String, cols: Int = 120, rows: Int = 40, markers: [String: String] = [:]) -> [String] {
    base + [
      "new-session", "-d", "-P", "-F", "#{pane_id}", "-s", session, "-x", String(cols), "-y", String(rows), "-c",
      Self.literalArg(Self.literalPath(cwd)),
    ] + ["--"] + argv.map(Self.literalArg) + markerCommands(markers)
  }

  /// The launch markers as commands of the SAME tmux invocation (`; set-option …` after the command that makes the pane): a session never
  /// exists without them, so a Talos that dies right after the launch still finds its own agent marked at the next start.
  public func markerCommands(_ markers: [String: String]) -> [String] {
    markers.keys.sorted().flatMap { [";", "set-option", "-t", "\(sessionTarget):", "@\($0)", Self.literalArg(markers[$0] ?? "")] }
  }

  /// A fresh window for the agent when our pane is gone but the session still holds someone else's pane.
  public func newWindow(argv: [String], cwd: String, markers: [String: String] = [:]) -> [String] {
    base + ["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "\(sessionTarget):", "-c", Self.literalArg(Self.literalPath(cwd))]
      + ["--"] + argv.map(Self.literalArg) + markerCommands(markers)
  }

  /// Respawns the pane and clears its history in the same tmux invocation. The two run back to back inside the server, before
  /// the new child can print: a separate `clear-history` after this one could run after a child that exits at once had printed
  /// its last line, and wipe it (OBSERVED, tmux 3.8: the line was in history once "Pane is dead" scrolled it there).
  public func respawnPane(argv: [String], cwd: String, markers: [String: String] = [:]) -> [String] {
    base + ["respawn-pane", "-k", "-t", paneTarget, "-c", Self.literalArg(Self.literalPath(cwd))]
      + ["--"] + argv.map(Self.literalArg) + [";", "clear-history", "-t", paneTarget] + markerCommands(markers)
  }

  public static let paneStateFormat =
    "#{pane_pid}|#{pane_dead}|#{pane_dead_status}|#{pane_dead_signal}|#{window_activity}|#{session_created}|#{pane_id}"

  public func paneState() -> [String] { base + ["display-message", "-p", "-t", paneTarget, Self.paneStateFormat] }

  public func capturePane() -> [String] { base + ["capture-pane", "-p", "-J", "-t", paneTarget] }

  /// The screen and the pane's last output time in one tmux invocation: the server runs the two back to back, so no output lands
  /// between them. A repaint on the screen is then paired with its own output time, never an older one read before it.
  public func captureWithActivity() -> [String] {
    capturePane() + [";", "display-message", "-p", "-t", paneTarget, "#{window_activity}"]
  }

  /// `captureWithActivity`'s answer: the capture as `capturePane` prints it, and the output time on the line after it. nil when that
  /// last line is not a time.
  public static func parseCaptureWithActivity(_ out: String) -> (text: String, activity: Double)? {
    let body = out.hasSuffix("\n") ? String(out.dropLast()) : out
    guard let cut = body.lastIndex(of: "\n"), let activity = Double(body[body.index(after: cut)...]) else { return nil }
    return (String(body[...cut]), activity)
  }

  /// The screen with its colours (`-e`): the placeholder in Claude's input box is dim, a draft is not (`InputBoxAttributes`).
  public func capturePaneEscaped() -> [String] { base + ["capture-pane", "-e", "-p", "-J", "-t", paneTarget] }

  /// The screen plus `lines` of history. A dead pane needs it: tmux 3.8 scrolls the last output into history to print
  /// "Pane is dead (…)" (OBSERVED).
  public func captureRecent(lines: Int) -> [String] {
    base + ["capture-pane", "-p", "-J", "-S", "-\(lines)", "-t", paneTarget]
  }

  /// Raw bytes as hex (`send-keys -H`), so nothing is interpreted as a key name.
  public func sendBytes(_ bytes: [UInt8]) -> [String] {
    base + ["send-keys", "-t", paneTarget, "-H"] + bytes.map { String(format: "%02x", $0) }
  }

  /// `1` when the pane is in a mode (copy mode after a wheel scroll): `send-keys` then goes to the mode, not the agent.
  public func paneInMode() -> [String] { base + ["display-message", "-p", "-t", paneTarget, "#{pane_in_mode}"] }

  /// Leaves copy mode (or any mode) in our pane.
  public func cancelMode() -> [String] { base + ["send-keys", "-t", paneTarget, "-X", "cancel"] }

  /// Leaves copy mode (only when the pane is in one) and sends the bytes, as ONE tmux invocation. Two invocations leave a gap:
  /// a wheel-up landing between `send-keys -X cancel` and `send-keys -H` puts the pane back in copy mode and the key goes to
  /// the mode, not the agent (OBSERVED: the restart's one Enter swallowed, the restart killed 15 s later). tmux runs one
  /// command list without returning to its event loop, so nothing can slip in between.
  /// `if-shell -F` (not `copy-mode -q`) because it exists on every tmux we accept (>= 3.2); a bare `send-keys -X cancel`
  /// chained with `;` fails "not in a mode" and drops the bytes when the pane is not in a mode (the normal case).
  public func sendBytesLeavingMode(_ bytes: [UInt8]) -> [String] {
    base + [
      "if-shell", "-F", "-t", paneTarget, "#{pane_in_mode}", "send-keys -t \(paneTarget) -X cancel", ";",
      "send-keys", "-t", paneTarget, "-H",
    ] + bytes.map { String(format: "%02x", $0) }
  }

  /// Literal text with no key-name parsing (`-l`). The Enter goes separately: a program reads one chunk as a paste.
  public func sendLiteral(_ text: String) -> [String] {
    base + ["send-keys", "-t", paneTarget, "-l", "--", Self.literalArg(text)]
  }
  /// `n` Backspace keys in one invocation: each deletes the character before the cursor, and none does anything at the start of the box.
  public func sendBackspaces(_ n: Int) -> [String] { base + ["send-keys", "-t", paneTarget] + Array(repeating: "BSpace", count: n) }
  public func sendEnter() -> [String] { base + ["send-keys", "-t", paneTarget, "Enter"] }

  /// What a `…UnlessInMode` send prints, and all it prints: `inModeMarker` when the pane was in a mode and nothing was sent,
  /// `sentMarker` after the keys went. Anything else (nothing at all, both, other words) is a send nobody can vouch for.
  public static let inModeMarker = "talos-in-mode"
  public static let sentMarker = "talos-sent"

  /// The check of the pane's mode and the send as ONE tmux invocation: `if-shell -F '#{pane_in_mode}'` runs the send only when the pane
  /// is in no mode, and prints `inModeMarker` instead when it is in one. tmux runs the whole list without returning to its event loop,
  /// so a wheel-up cannot land between the check and the keys (as two invocations, `paneInMode` then `send-keys`, it could, and the
  /// keys went to copy mode as its commands). Unlike `sendBytesLeavingMode` this never leaves the mode: the owner scrolled back to
  /// read, and what is owed waits. The send is one string for tmux's own parser, so each word is quoted for it (`commandWord`); the
  /// `sentMarker` is printed by a second command of that string, which tmux runs only if the send did not fail.
  func unlessInMode(_ send: [String]) -> [String] {
    base + [
      "if-shell", "-F", "-t", paneTarget, "#{pane_in_mode}", "display-message -p \(Self.inModeMarker)",
      send.map(Self.commandWord).joined(separator: " ") + " ; display-message -p \(Self.sentMarker)",
    ]
  }

  /// One word of a command string as tmux's parser reads it back, whatever is in it: plain when it is only letters, digits and
  /// `_-%=:.`, else in single quotes (nothing is special inside them) with each `'` written as `'\''`.
  public static func commandWord(_ s: String) -> String {
    let plain = !s.isEmpty && s.unicodeScalars.allSatisfy { c in
      c.isASCII && (CharacterSet.alphanumerics.contains(c) || "_-%=:.".unicodeScalars.contains(c))
    }
    return plain ? s : "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
  }

  public func sendLiteralUnlessInMode(_ text: String) -> [String] { unlessInMode(["send-keys", "-t", paneTarget, "-l", "--", text]) }
  public func sendEnterUnlessInMode() -> [String] { unlessInMode(["send-keys", "-t", paneTarget, "Enter"]) }
  public func sendBackspacesUnlessInMode(_ n: Int) -> [String] {
    unlessInMode(["send-keys", "-t", paneTarget] + Array(repeating: "BSpace", count: n))
  }

  /// What a `…UnlessInMode` send that ran said: true when the keys went (`sentMarker` alone), false when the pane was in a mode
  /// (`inModeMarker` alone), nil for anything else. Only true counts as sent.
  public static func parseModeSend(_ out: String) -> Bool? {
    switch out.trimmingCharacters(in: .whitespacesAndNewlines) {
    case sentMarker: return true
    case inModeMarker: return false
    default: return nil
    }
  }

  /// One of the three keys a tap on a dialog may send, by tmux key NAME (tmux turns it into the bytes the pane's own cursor-key mode wants:
  /// Claude's Select runs with application cursor keys, so raw bytes would be the wrong ones). The type admits Up, Down and Enter and nothing
  /// else: no text, no digit, no raw byte. It leaves copy mode first, in the same invocation (see `sendBytesLeavingMode`).
  public func sendDialogKey(_ key: DialogKey) -> [String] {
    base + [
      "if-shell", "-F", "-t", paneTarget, "#{pane_in_mode}", "send-keys -t \(paneTarget) -X cancel", ";", "send-keys", "-t", paneTarget, key.rawValue,
    ]
  }

  /// One tab left or right among the agent's several questions (`PaneTabs`): an arrow by key name, which picks nothing. Leaves copy mode first.
  public func sendTabArrow(_ a: TabArrow) -> [String] {
    base + ["if-shell", "-F", "-t", paneTarget, "#{pane_in_mode}", "send-keys -t \(paneTarget) -X cancel", ";", "send-keys", "-t", paneTarget, a.rawValue]
  }

  /// The number key of a numbered Select (a tool permission's row, a question's row): `1` to `9`, by the digit itself, and nothing else.
  /// Leaves copy mode first, in the same invocation.
  public func sendSelectNumber(_ n: SelectNumber) -> [String] {
    base + [
      "if-shell", "-F", "-t", paneTarget, "#{pane_in_mode}", "send-keys -t \(paneTarget) -X cancel", ";", "send-keys", "-t", paneTarget, "-l", "--", String(n.value),
    ]
  }

  /// The owner's own words for a question's free-text row, typed literally (`-l`: tmux reads no key name in it). Only a text `PaneSelect.cleanAnswerText`
  /// passed (`AnswerText` can be made from no other). Leaves copy mode first.
  public func sendAnswerText(_ t: AnswerText) -> [String] {
    base + [
      "if-shell", "-F", "-t", paneTarget, "#{pane_in_mode}", "send-keys -t \(paneTarget) -X cancel", ";", "send-keys", "-t", paneTarget, "-l", "--", Self.literalArg(t.text),
    ]
  }

  /// Escape, by key name, for the computer-use permission dialog (`ComputerUseDismiss`): the only key sent to it. Leaves copy mode first,
  /// in the same invocation, as `sendDialogKey` does.
  public func sendEscape() -> [String] {
    base + ["if-shell", "-F", "-t", paneTarget, "#{pane_in_mode}", "send-keys -t \(paneTarget) -X cancel", ";", "send-keys", "-t", paneTarget, "Escape"]
  }

  public func clearHistory() -> [String] { base + ["clear-history", "-t", paneTarget] }

  /// Every pane of the session (all windows), by id.
  public func listPanes() -> [String] { base + ["list-panes", "-s", "-t", sessionTarget, "-F", "#{pane_id}"] }

  /// The tmux server's own pid (`#{pid}`), asked of the server on this socket.
  public func serverPid() -> [String] { base + ["display-message", "-p", "-t", sessionTarget, "#{pid}"] }

  public func killSession() -> [String] { base + ["kill-session", "-t", sessionTarget] }

  /// `#{client_activity}` (seconds since 1970) of each client attached to the session, with a `V` row for the remote terminal view's
  /// own client (Option C's typing guard). The view starts its `-C attach -f ignore-size` client with `TERM=talos-view`, and a client's
  /// `#{client_termname}` is the TERM it was started with, so the view is told apart by that name and not by control mode: an iTerm2
  /// `-CC` client is a control-mode client too, but it is a person, and its number row counts. Watching the pane is never read as the
  /// owner being at the keyboard (startup keys, restarts, idle parking). Same format as the bridge's tmux-commands.ts.
  public func listClientsActivity() -> [String] {
    base + ["list-clients", "-t", sessionTarget, "-F", "#{?#{==:#{client_termname},talos-view},V,#{client_activity}}"]
  }

  /// `listClientsActivity` output → one time per attached client that is a person's terminal, empty when there is none. A `V` row is
  /// the remote view and is skipped. nil when any other row can't be read, an empty one included: that can't be told from a person at
  /// the keyboard, and isn't "nobody is typing". tmux ends every row with a newline, so one at the very end is not a row.
  public static func parseClientActivity(_ out: String) -> [Double]? {
    if out.isEmpty { return [] }
    var rows = out.components(separatedBy: "\n")
    if rows.last == "" { rows.removeLast() }  // the newline after tmux's last row, not an empty client row
    var times: [Double] = []
    for r in rows.map({ $0.trimmingCharacters(in: .whitespaces) }) {
      if r == "V" { continue }  // the remote view's client: not someone at the keyboard
      guard let t = Double(r), t.isFinite else { return nil }
      times.append(t)
    }
    return times
  }

  /// `paneInMode` output → false for `0` (no mode), true for `1`, nil for anything else: a value that was not read is not "no
  /// mode", and only "no mode" lets the pointer typer send a key.
  public static func parseInMode(_ out: String) -> Bool? {
    switch out.trimmingCharacters(in: .whitespacesAndNewlines) {
    case "0": return false
    case "1": return true
    default: return nil
    }
  }

  /// A failed `has-session` means the session is gone only when tmux itself says so: it answered "no such session", or
  /// nothing is listening on the socket. Any other failure (a timeout, the socket refusing under load, `Process.run`
  /// throwing at the file limit) says nothing about the worker.
  public static func saysGone(status: Int32, stderr: String, timedOut: Bool) -> Bool {
    guard status != 0, !timedOut else { return false }
    return stderr.contains("can't find session") || stderr.contains("no server running")
      || (stderr.contains("error connecting to") && stderr.contains("(No such file or directory)"))
  }

  /// `saysGone` from the SOCKET ("no server running on <path>" when it refuses, "error connecting to <path> (No such file or directory)"),
  /// not from a tmux that answered ("can't find session"). A server that is only refusing connections under load prints the first, while
  /// the agent in its pane lives on: this wording alone is never proof, it needs the agent's own process group to be gone as well.
  public static func saysSocketGone(status: Int32, stderr: String, timedOut: Bool) -> Bool {
    saysGone(status: status, stderr: stderr, timedOut: timedOut) && !stderr.contains("can't find session")
  }

  /// tmux's own answer when the command reached a server that was shutting down: the last session had just been killed
  /// and the server was on its way out, so nothing ran. Reproduced with plain tmux (kill the only session, then at once
  /// `new-session` on the same socket: about 1 in 600 fails this way, more under load). A command that fails like this
  /// created nothing, so asking again is safe: the second try finds the socket gone and starts a new server. A timeout is
  /// never this: the command may have run, and asking again could start the agent twice. The wording is the one in tmux 3.8's
  /// binary (`CLIENT_EXIT_LOST_SERVER`'s message); the older "lost server" is not in it.
  public static func saysServerWentAway(status: Int32, stderr: String, timedOut: Bool) -> Bool {
    guard status != 0, !timedOut else { return false }
    return stderr.contains("server exited unexpectedly")
  }

  /// The terminal pane's viewer (D2). `-f` is harmless when the server already runs.
  /// `-u`: a Finder or login-item launch has no LANG/LC_*, and without it tmux treats the client as not UTF-8 and draws every
  /// non-ASCII cell as `_` (Claude's prompt glyph, boxes, bullets). Also what "Copy tmux attach command" copies.
  public func attach() -> [String] { base + ["-u", "attach-session", "-t", sessionTarget] }

  /// Session user options (`@talos_*`) remember what the running pane was launched with, across app restarts.
  public func setOption(_ key: String, _ value: String) -> [String] {
    base + ["set-option", "-t", "\(sessionTarget):", "@\(key)", Self.literalArg(value)]
  }

  public func showOption(_ key: String) -> [String] {
    base + ["show-options", "-v", "-t", "\(sessionTarget):", "@\(key)"]
  }

  public struct PaneState: Equatable, Sendable {
    /// nil once the pane is dead (tmux 3.8 prints an empty `#{pane_pid}` for a dead pane: OBSERVED).
    public var pid: Int32?
    public var dead: Bool
    public var exitStatus: Int32?
    public var exitSignal: Int32?
    /// Last output, seconds since 1970 (`#{window_activity}`).
    public var activity: Double?
    public var sessionCreated: Double?
    public var paneId: String? = nil
  }

  public static func parsePaneState(_ out: String) -> PaneState? {
    let line = out.split(separator: "\n").first.map(String.init) ?? ""
    let f = line.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
    guard f.count >= 6, f[1] == "0" || f[1] == "1" else { return nil }
    let pid = Int32(f[0]).flatMap { $0 > 0 ? $0 : nil }
    let dead = f[1] == "1"
    if !dead && pid == nil { return nil }
    return PaneState(
      pid: pid, dead: dead, exitStatus: Int32(f[2]), exitSignal: parseSignal(f[3]), activity: Double(f[4]),
      sessionCreated: Double(f[5]), paneId: f.count > 6 && isPaneId(f[6]) ? f[6] : nil)
  }

  /// tmux 3.8 answers `display-message` for a missing pane or session with exit 0 and a row of empty fields (`||||||`),
  /// not an error. That row is "gone"; any other row that does not parse says nothing.
  public static func isEmptyPaneRow(_ out: String) -> Bool {
    let line = out.split(separator: "\n", omittingEmptySubsequences: false).first.map(String.init) ?? ""
    return line.contains("|") && line.allSatisfy { $0 == "|" || $0 == " " }
  }

  /// `#{pane_dead_signal}` is a lowercase name in tmux 3.8 (`term`, `kill`: OBSERVED), a number in older builds.
  public static func parseSignal(_ s: String) -> Int32? {
    let t = s.trimmingCharacters(in: .whitespaces).lowercased()
    if t.isEmpty { return nil }
    if let n = Int32(t) { return n }
    let names: [String: Int32] = [
      "hup": 1, "int": 2, "quit": 3, "ill": 4, "trap": 5, "abrt": 6, "emt": 7, "fpe": 8, "kill": 9, "bus": 10,
      "segv": 11, "sys": 12, "pipe": 13, "alrm": 14, "term": 15, "usr1": 30, "usr2": 31,
    ]
    let bare = t.hasPrefix("sig") ? String(t.dropFirst(3)) : t
    return names[bare] ?? -1
  }

  /// Every pane of every session on the socket, one row each, in ONE tmux launch (`list-panes -a`): the supervisor reads all the sessions it
  /// watches from this instead of asking about each (`display-message`, `has-session`) every tick. A session that is not in the output
  /// does not exist. `pane_active` and `window_active` pick the pane `=session:` would name when a session holds more than one.
  public static let paneTableFormat =
    "#{pane_id}|#{pane_pid}|#{pane_dead}|#{pane_dead_status}|#{pane_dead_signal}|#{window_activity}|#{session_created}|#{pane_in_mode}|#{pane_active}|#{window_active}|#{session_name}"

  public func listAllPanes() -> [String] { base + ["list-panes", "-a", "-F", Self.paneTableFormat] }

  /// One row of `listAllPanes`. `state` is nil for a row that did not read (a pane with no pid that is not dead, a field missing): said
  /// by the row's session name alone, never trusted for anything else.
  public struct PaneRow: Equatable, Sendable {
    public var session: String
    public var paneId: String
    public var state: PaneState?
    public var inMode: Bool
    /// The pane `=session:` names: the active pane of the active window.
    public var isSessionsPane: Bool
    /// A row that had too few columns to say whose it is.
    var isUnnamed: Bool { session.isEmpty && state == nil }
  }

  public struct PaneTable: Equatable, Sendable {
    public var rows: [PaneRow]
    public init(rows: [PaneRow]) { self.rows = rows }

    /// What the table says of one session (the pane `=session:` names) or of one pane id (`%N`, named anywhere on the server).
    public enum Lookup: Equatable, Sendable {
      case state(PaneState)
      /// No pane of this session is in the table: the session does not exist (tmux's own answer to `has-session`).
      case sessionAbsent
      /// The session exists but not this pane id.
      case paneAbsent
      /// A row names it but did not read.
      case unreadable
    }

    public func lookup(session: String, paneId: String?) -> Lookup {
      // a pane id is the server's, not the session's (a new server hands out the same ids again): found wherever it is, as `-t %N` finds it
      if let id = paneId, let row = rows.first(where: { $0.paneId == id }) { return row.state.map { .state($0) } ?? .unreadable }
      let mine = rows.filter { $0.session == session }
      // a row too short to name its session may be this one: no row of it is not "it does not exist"
      guard !mine.isEmpty else { return rows.contains(where: \.isUnnamed) ? .unreadable : .sessionAbsent }
      if paneId != nil { return .paneAbsent }
      guard let row = mine.first(where: { $0.isSessionsPane }) ?? mine.first else { return .unreadable }
      return row.state.map { .state($0) } ?? .unreadable
    }
  }

  /// `listAllPanes` output → the table. Never fails: a row that does not read keeps only its session name (`state` nil), so a broken row of
  /// some other session cannot hide the ones that read. A row too short to carry its name belongs to nobody, and makes every session
  /// that has no row of its own unreadable (not gone).
  public static func parsePaneTable(_ out: String) -> PaneTable {
    var rows: [PaneRow] = []
    for line in out.split(separator: "\n", omittingEmptySubsequences: true) {
      // the session name is the last column and takes the rest of the row: a name may hold a `|`
      let f = line.split(separator: "|", maxSplits: 10, omittingEmptySubsequences: false).map(String.init)
      guard f.count == 11 else {
        rows.append(PaneRow(session: "", paneId: "", state: nil, inMode: false, isSessionsPane: false))  // too short to say whose
        continue
      }
      let state = parsePaneState([f[1], f[2], f[3], f[4], f[5], f[6], f[0]].joined(separator: "|"))
      rows.append(PaneRow(session: f[10], paneId: f[0], state: state, inMode: f[7] == "1", isSessionsPane: f[8] == "1" && f[9] == "1"))
    }
    return PaneTable(rows: rows)
  }

  /// Every client of the server, with the session it is attached to and its last key: ONE launch for all the sessions (`list-clients`
  /// without `-t`). The activity column is the same as `listClientsActivity`'s: `V` for the remote terminal view's own client.
  public static let clientTableFormat = "#{?#{==:#{client_termname},talos-view},V,#{client_activity}} #{client_session}"

  public func listAllClients() -> [String] { base + ["list-clients", "-F", Self.clientTableFormat] }

  /// What the clients table says of one session: when each person's client last typed, or that a row of it did not read.
  public enum SessionClients: Equatable, Sendable {
    case times([Double])
    case unreadable
  }

  public struct ClientTable: Equatable, Sendable {
    public var bySession: [String: SessionClients]
    public init(bySession: [String: SessionClients]) { self.bySession = bySession }

    /// A session no client is attached to has no row: nobody is typing in it (what `list-clients -t` printed for it, nothing).
    public func clients(session: String) -> SessionClients { bySession[session] ?? .times([]) }
  }

  /// `listAllClients` output → the table. nil when a row cannot even be told to a session (no session name): that could be anyone's client,
  /// and unread is not "nobody is typing". A row of a session whose activity does not read makes that session `.unreadable`, as it does in
  /// `parseClientActivity`, and no other.
  public static func parseClientTable(_ out: String) -> ClientTable? {
    var by: [String: SessionClients] = [:]
    var rows = out.components(separatedBy: "\n")
    if rows.last == "" { rows.removeLast() }
    for line in rows {
      // the activity is the first column (a number or `V`: no space in it); the session name is the rest of the row, spaces and all
      guard let space = line.firstIndex(of: " ") else { return nil }  // an empty row, or a row with no session name
      let session = String(line[line.index(after: space)...])
      guard !session.isEmpty else { return nil }  // no session name
      let rest = line[..<space].trimmingCharacters(in: .whitespaces)
      if by[session] == .unreadable { continue }
      if rest == "V" {
        if by[session] == nil { by[session] = .times([]) }
        continue
      }
      guard let t = Double(rest), t.isFinite else {
        by[session] = .unreadable
        continue
      }
      if case .times(let have)? = by[session] { by[session] = .times(have + [t]) } else { by[session] = .times([t]) }
    }
    return ClientTable(bySession: by)
  }

  /// capture-pane output → rows, bottom-anchored (trailing blank rows dropped).
  public static func parseCapture(_ out: String) -> [String] {
    var rows = out.components(separatedBy: "\n").map { $0.replacingOccurrences(of: "\r", with: "") }
    while let last = rows.last, last.trimmingCharacters(in: .whitespaces).isEmpty { rows.removeLast() }
    return rows
  }
}

public enum TabArrow: String, Sendable { case left = "Left", right = "Right" }

/// The number key a Select row is chosen by: one digit, 1 to 9.
public struct SelectNumber: Equatable, Sendable {
  public let value: Int
  public init?(_ n: Int) {
    guard (1...9).contains(n) else { return nil }
    value = n
  }
}

/// A free-text answer that passed `PaneSelect.cleanAnswerText`: one line, at most 500 characters, no control or invisible character.
public struct AnswerText: Equatable, Sendable {
  public let text: String
  public init?(_ raw: String) {
    guard let t = PaneSelect.cleanAnswerText(raw), t == raw else { return nil }
    text = t
  }
}
