import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Issue 1577: on a Mac with no tmux 3.2 the real CLI drew its folder-trust dialog, then a burst of terminal queries (including a
/// kitty-graphics APC and a private OSC), and Talos's terminal stayed blank. The bytes below have the shape of that capture with
/// synthetic text: words placed by cursor-column moves (CSI n G), not spaces, as the CLI draws them.
enum TrustDialogBytes {
  static let esc = "\u{1B}"
  static func dialog(folder: String = "/home/alex/agent") -> String { [
    "\(esc)7\(esc)[r\(esc)8\(esc)[?25l\(esc)[?2004h\(esc)[?2031h\(esc)[?1004h\r\r\n",
    "\(esc)[38;2;255;193;7m\(String(repeating: "\u{2500}", count: 100))\(esc)[39m\r\r\n",
    "\(esc)[2G\(esc)[1mAccessing\(esc)[12Gworkspace:\(esc)[22m\r\r\n\r\r\n",
    "\(esc)[2G\(esc)[1m\(folder)\(esc)[22m\r\r\n\r\r\n",
    "\(esc)[2GQuick\(esc)[8Gsafety\(esc)[15Gcheck:\(esc)[22GIs\(esc)[25Gthis\(esc)[30Ga\(esc)[32Gproject\r\r\n\r\r\n",
    "\(esc)[2G\u{26A0}\(esc)[4GThis\(esc)[9Gfolder\(esc)[16Gconfigures\(esc)[27Ghooks\(esc)[33Gthat\(esc)[38Gcan\(esc)[42Grun\r\r\n\r\r\n",
    "\(esc)[2G\(esc)]8;id=ab;https://example.invalid/security\u{07}\(esc)[38;2;153;153;153mSecurity guide\(esc)[39m\(esc)]8;;\u{07}\r\r\n\r\r\n",
    "\(esc)[2G\(esc)[38;2;177;185;249m\u{276F}\(esc)[4GNo,\(esc)[8Gexit\(esc)[39m\r\r\n",
    "\(esc)[4GYes,\(esc)[9GI\(esc)[11Gtrust\(esc)[17Gthis\(esc)[22Gfolder\r\r\n\r\r\n",
    "\(esc)[2G\(esc)[38;2;153;153;153menter\(esc)[8Gto\(esc)[11Gconfirm\(esc)[19G\u{00B7}\(esc)[21Gesc\(esc)[25Gto\(esc)[28Gcancel\(esc)[39m\r\r\n",
  ].joined() }
  static let dialog = dialog()
  /// The query burst that followed, as captured.
  static let queries =
    "\(esc)[1C\(esc)[4A\(esc)]11;?\u{07}\(esc)[c\(esc)[>0q\(esc)[?u\(esc)]7501;?\u{07}\(esc)[c\(esc)[<u\(esc)[>5u\(esc)[>4;2m"
    + "\(esc)[?2026$p\(esc)_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\(esc)\\\(esc)[16t\(esc)[?1016$p\(esc)[c\(esc)]7501;state=blocked:app=x:kind=permission:msg=dA==\u{07}"
}

@Suite("Direct host: the trust dialog is on the screen")
struct PtyTrustDialogScreenTests {
  @Test func theDialogBytesAloneReachTheScreen() throws {
    let h = SwiftTermPtyHost(cols: 120, rows: 40)
    h.showForTests(Array((TrustDialogBytes.dialog + TrustDialogBytes.queries).utf8))
    let rows = try #require(h.visibleRows())
    #expect(rows.contains { $0.contains("Yes, I trust this folder") }, "\(rows)")
  }

  @Test func aProcessThatPrintsTheDialogThenTheQueriesAndWaitsShowsTheDialog() throws {
    let dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString.prefix(8))"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    try Data((TrustDialogBytes.dialog + TrustDialogBytes.queries).utf8).write(to: URL(fileURLWithPath: dir + "/bytes"))
    let host = SwiftTermPtyHost(cols: 120, rows: 40)
    try host.start(
      executable: "/bin/sh", args: ["-c", "stty raw -echo; cat '\(dir)/bytes'; read -r k"], env: ["PATH": "/usr/bin:/bin"], cwd: dir)
    defer { host.terminate(graceSeconds: 1) }
    let until = Date().addingTimeInterval(10 * waitScale)
    var rows: [String] = []
    while Date() < until {
      rows = host.visibleRows() ?? []
      if rows.contains(where: { $0.contains("Yes, I trust this folder") }) { break }
      usleep(50_000)
    }
    #expect(rows.contains { $0.contains("Yes, I trust this folder") }, "\(rows)")
  }

  @Test func theRowsHaveNoNulCellsSoTheGapsAreSpacesInBothReads() throws {
    let h = SwiftTermPtyHost(cols: 120, rows: 40)
    h.showForTests(Array((TrustDialogBytes.dialog + TrustDialogBytes.queries).utf8))
    for rows in [try #require(h.visibleRows()), try #require(h.visibleRowsEscaped())] {
      #expect(rows.allSatisfy { !$0.contains("\0") }, "\(rows)")
      #expect(rows.contains { $0.contains("Yes, I trust this folder") }, "\(rows)")
    }
  }

  /// What the Terminals window shows for the no-tmux host is `hostScreen().joined("\n")` in an NSTextView (TerminalWindow.showDirect). The
  /// window controller needs a running app, so this is the nearest seam: the same joined text in the same kind of view, drawn offscreen.
  /// A NUL in a line makes AppKit drop that line from the drawing (measured here: the control below), which is how a screen full of NUL
  /// cells reads as blank; the fixed rows draw all of the dialog.
  @MainActor func ink(_ text: String) -> Int {
    let t = NSTextView(frame: NSRect(x: 0, y: 0, width: 900, height: 700))
    t.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
    t.drawsBackground = true
    t.backgroundColor = .white
    t.textColor = .black
    t.string = text
    guard let rep = t.bitmapImageRepForCachingDisplay(in: t.bounds) else { return 0 }
    t.cacheDisplay(in: t.bounds, to: rep)
    var n = 0
    for y in 0..<rep.pixelsHigh { for x in 0..<rep.pixelsWide where (rep.colorAt(x: x, y: y)?.brightnessComponent ?? 1) < 0.5 { n += 1 } }
    return n
  }

  @Test @MainActor func theWindowTextHasTheDialogAndDrawsItAll() throws {
    let h = SwiftTermPtyHost(cols: 120, rows: 40)
    h.showForTests(Array((TrustDialogBytes.dialog + TrustDialogBytes.queries).utf8))
    let shown = try #require(h.visibleRows()).joined(separator: "\n")
    #expect(shown.contains("Yes, I trust this folder"))
    let withNul = shown.replacingOccurrences(of: " ", with: "\0")
    #expect(ink(withNul) < ink(shown), "control: a NUL in a line costs the window that line")
    #expect(ink(shown) == ink(shown.replacingOccurrences(of: "\0", with: " ")), "no NUL is left in what the window draws")
  }

  /// A folder named in Chinese, and one with an emoji: wide characters, each followed by an empty cell. The popup must name the folder as it is
  /// written, and the plain and the coloured read must agree by column.
  @Test(arguments: ["/home/alex/\u{5F20}\u{4E09}/agent", "/home/alex/\u{1F680}proj", "/home/alex/plain"]) func aWideCharacterFolderIsNamedExactly(folder: String) throws {
    let h = SwiftTermPtyHost(cols: 120, rows: 40)
    h.showForTests(Array((TrustDialogBytes.dialog(folder: folder) + TrustDialogBytes.queries).utf8))
    let rows = try #require(h.visibleRows())
    #expect(rows.contains { $0.trimmingCharacters(in: .whitespaces) == folder }, "\(rows)")
    #expect(try #require(h.visibleRowsEscaped()).map { InputBoxAttributes.stripEscapes($0) } == rows)
    let d = try #require(DialogReader.read(rows: rows), "\(rows)")
    #expect(d.subject == folder)
  }

  /// The hooks-warning variant is still the folder-trust dialog: classified, and read exactly (folder named, two rows) for the popup.
  @Test func theHooksWarningVariantIsTheTrustDialogAndReadsForThePopup() throws {
    let h = SwiftTermPtyHost(cols: 120, rows: 40)
    h.showForTests(Array((TrustDialogBytes.dialog + TrustDialogBytes.queries).utf8))
    let rows = try #require(h.visibleRows())
    #expect(DialogMatcher.classify(rows) == .trust)
    #expect(DialogMatcher.liveClassify(rows) == .trust)
    let d = try #require(DialogReader.read(rows: rows), "\(rows)")
    #expect(d.kind == .trust)
    #expect(d.subject == "/home/alex/agent")
    #expect(d.options == ["No, exit", "Yes, I trust this folder"])
  }
}

/// The same dialog through the supervisor on the no-tmux host. Talos's policy for Main's folder trust is the owner's click on the popup:
/// nothing here presses a key by itself, for the agent's own folder or for any other (the owner may be named a folder Talos did not make).
@Suite("Direct host: the trust dialog reaches the owner's popup", .serialized)
struct PtyTrustDialogPopupTests {
  /// nil is the rig's own agent folder: a later auto-trust of it would show up here.
  @Test(arguments: [String?.none, "/home/alex/some-other-project", "/home/alex/\u{5F20}\u{4E09}/\u{1F680}proj"])
  func theDialogIsAPopupAndNothingIsPressedForAnyFolder(other: String?) throws {
    let keys = KeyLog()
    let folderFile = TestTemp.base + "talos-unit-\(UUID().uuidString.prefix(8))"
    let r = try Rig(.direct, scenario: "main-trust-cursor-moves.sh", env: ["FAKE_DLG_KEYLOG": keys.path, "FAKE_TRUST_DIR_FILE": folderFile])
    defer { r.teardown(); keys.remove(); unlink(folderFile) }
    let folder = other ?? r.agentDir
    try Data(folder.utf8).write(to: URL(fileURLWithPath: folderFile))
    r.start()
    #expect(r.wait(25) { r.sup.safetyPopupItem() != nil }, "audit: \(r.audit)")
    let item = try #require(r.sup.safetyPopupItem())
    #expect(item.dialog.kind == .trust)
    #expect(item.dialog.subject == folder)
    #expect(item.dialog.options == ["No, exit", "Yes, I trust this folder"])
    // The terminal's own replies to the CLI's queries land in the log as ESC and CHAR entries, and stop. Wait for them to stop, then nothing
    // at all may arrive until the owner answers.
    var last = -1
    #expect(r.wait(15) { defer { last = keys.keys.count }; return keys.keys.count == last && last > 0 && { usleep(300_000); return keys.keys.count == last }() })
    let settled = keys.keys
    #expect(!settled.contains { $0 == "ENTER" || $0 == "UP" || $0 == "DOWN" }, "\(settled)")
    Thread.sleep(forTimeInterval: 2 * waitScale)  // timing-ok: a negative window, nothing may arrive in it
    #expect(keys.keys == settled, "something was typed at the dialog by itself: \(keys.keys.dropFirst(settled.count))")
  }
}
