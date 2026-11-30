import Foundation
import SwiftTerm
import TalosDesktopCore

/// A keyframe for the remote shell's viewer: one picture of what the shell shows, written as the escape sequences that draw it, from the
/// headless `Terminal` that has been fed every byte the shell printed. A viewer that fell out of the bridge's ring (or came back late) clears
/// its screen with this and goes on with the output after it. It is drawn from the terminal's cells, never cut from the raw stream, so it never
/// ends in the middle of an escape sequence.
///
/// What it holds: the screen and up to `maxHistory` lines of history above it, with colors and styles; the cursor; bracketed paste and
/// application cursor keys when the shell turned them on; and the alternate screen when a full-screen program shows it. What it does not: mouse
/// modes, the cursor's visibility or shape, window titles, images. A cell holds printable text only, so nothing here can carry an escape sequence
/// the shell printed.
enum RemoteShellKeyframe {
  static let maxHistory = 1000
  static let esc = "\u{1B}"

  /// The keyframe, at most `maxBytes` raw bytes, or nil when even the bare screen does not fit (the caller closes with `keyframe`).
  /// Oldest history goes first when it is too big, then the colors.
  static func render(_ t: Terminal, maxBytes: Int = RemoteShellWire.keyMaxBytes) -> [UInt8]? {
    let active = t.contentSnapshot(region: .history(maximumScrollbackRows: maxHistory))
    let alt = active.inputState.isAlternateBuffer
    // while a full-screen program is up, the shell's own screen and history are the normal buffer's
    let base = alt ? t.contentSnapshot(region: .history(maximumScrollbackRows: maxHistory), buffer: .normal) : active
    for colors in [true, false] {
      var keep = maxHistory
      while true {
        let bytes = compose(base: base, active: alt ? active : nil, history: keep, colors: colors)
        if bytes.count <= maxBytes { return bytes }
        let screen = base.rows.filter { $0.absoluteRow >= base.liveTopRow }.count
        let have = min(keep, base.rows.count - screen)
        if have == 0 { break }
        keep = have / 2
      }
    }
    return nil
  }

  private static func compose(base: TerminalContentSnapshot, active: TerminalContentSnapshot?, history: Int, colors: Bool) -> [UInt8] {
    var s = esc + "[?1049l" + esc + "[0m" + esc + "[r" + esc + "[?7h" + esc + "[?6l" + esc + "[H" + esc + "[2J" + esc + "[3J"
    s += picture(base, history: history, colors: colors)
    if let active {
      s += esc + "[?1049h" + esc + "[2J" + esc + "[H"
      s += picture(active, history: 0, colors: colors)
    }
    return Array(s.utf8)
  }

  /// The rows (the last `history` lines above the screen, then the screen), the cursor and the modes of one buffer.
  private static func picture(_ snap: TerminalContentSnapshot, history: Int, colors: Bool) -> String {
    let screenRows = snap.rows.filter { $0.absoluteRow >= snap.liveTopRow }
    let above = snap.rows.filter { $0.absoluteRow < snap.liveTopRow }.suffix(max(0, history))
    var s = (above + screenRows).map { row($0, colors: colors) }.joined(separator: "\r\n")
    let d = snap.inputState.dimensions
    let r = min(max(snap.cursorRow - snap.liveTopRow + 1, 1), max(d.rows, 1))
    let c = min(max(snap.cursorColumn + 1, 1), max(d.cols, 1))
    s += esc + "[\(r);\(c)H"
    if snap.inputState.bracketedPasteMode { s += esc + "[?2004h" }
    if snap.inputState.applicationCursor { s += esc + "[?1h" }
    return s
  }

  private static func row(_ r: TerminalContentRowSnapshot, colors: Bool) -> String {
    var last = -1
    for (i, cell) in r.cells.enumerated() where !(isBlank(cell.text) && isPlain(cell.attribute)) { last = i }
    var out = ""
    var current = ""  // the SGR text in force: empty is the terminal's own plain style
    for cell in r.cells.prefix(last + 1) where cell.width != 0 {
      let code = isPlain(cell.attribute) ? "" : sgr(cell.attribute)
      if colors, code != current {
        out += code.isEmpty ? esc + "[0m" : code
        current = code
      }
      out += printable(cell.text)
    }
    if colors, !current.isEmpty { out += esc + "[0m" }
    return out
  }

  /// A cell that shows nothing: no text, a space, or a control character (a cell nothing was written to).
  private static func isBlank(_ t: String) -> Bool { t.unicodeScalars.allSatisfy { $0.value <= 0x20 } }

  private static func isPlain(_ a: Attribute) -> Bool {
    func plain(_ c: Attribute.Color) -> Bool { c == .defaultColor || c == .defaultInvertedColor }
    return plain(a.fg) && plain(a.bg) && a.style == .none && a.underlineStyle == .none
  }

  /// A cell's text with every control character (C0, DEL, C1) turned into a space: a keyframe holds no escape sequence of the shell's.
  private static func printable(_ t: String) -> String {
    if t.isEmpty { return " " }
    return String(String.UnicodeScalarView(t.unicodeScalars.map { $0.value < 0x20 || ($0.value >= 0x7F && $0.value < 0xA0) ? " " : $0 }))
  }

  private static func sgr(_ a: Attribute) -> String {
    var codes = ["0"]
    let st = a.style
    if st.contains(.bold) { codes.append("1") }
    if st.contains(.dim) { codes.append("2") }
    if st.contains(.italic) { codes.append("3") }
    if st.contains(.underline) || a.underlineStyle != .none { codes.append("4") }
    if st.contains(.blink) { codes.append("5") }
    if st.contains(.inverse) { codes.append("7") }
    if st.contains(.invisible) { codes.append("8") }
    if st.contains(.crossedOut) { codes.append("9") }
    if let f = color(a.fg, base: 30, bright: 90, extended: 38) { codes.append(f) }
    if let b = color(a.bg, base: 40, bright: 100, extended: 48) { codes.append(b) }
    return esc + "[" + codes.joined(separator: ";") + "m"
  }

  private static func color(_ c: Attribute.Color, base: Int, bright: Int, extended: Int) -> String? {
    switch c {
    case .defaultColor, .defaultInvertedColor: return nil
    case .ansi256(let code):
      if code < 8 { return String(base + Int(code)) }
      if code < 16 { return String(bright + Int(code) - 8) }
      return "\(extended);5;\(code)"
    case .trueColor(let r, let g, let b): return "\(extended);2;\(r);\(g);\(b)"
    }
  }
}
