import Foundation
import Testing
@testable import TalosDesktopCore

/// Needs-you prompts: `DialogReader` reads the three known dialogs off a worker's pane (trust, MCP consent, login) and refuses
/// anything it can't read exactly. Every positive and negative below is a REAL capture (Fixtures/real-2.1.318 and
/// real-2.1.319/needs-you-capture) unless the test says SYNTHETIC, in which case it changes rows of a real one.
enum NeedsYouScreens {
  static let cap = "real-2.1.319/needs-you-capture"
  static let trustOptions = ["No, exit", "Yes, I trust this folder"]
  static let mcpOptions = ["Use this MCP server", "Use this and all future MCP servers in this project", "Continue without using this MCP server"]

  static func rows(_ name: String, in dir: String = cap) throws -> [String] { try RealScreens.rows(name, in: dir) }
  static func escaped(_ name: String, in dir: String = cap) throws -> [String] { try RealScreens.rows(name + ".ansi", in: dir) }

  /// The folder path row of a trust capture, as the dialog draws it (an independent read of the same file).
  static func pathRow(_ rows: [String]) -> String? {
    rows.first { $0.hasPrefix(" /") }?.trimmingCharacters(in: .whitespaces)
  }

  /// SYNTHETIC: a real screen with one row replaced.
  static func replacing(_ rows: [String], where match: (String) -> Bool, with new: [String]) -> [String] {
    var out: [String] = []
    for r in rows { out += match(r) ? new : [r] }
    return out
  }
}

@Suite("DialogReader reads the known dialogs")
struct DialogReaderTests {
  typealias S = NeedsYouScreens

  // MARK: trust

  @Test(arguments: [
    ("01-trust-first", 0), ("02-trust-down", 1), ("03-trust-down2", 0), ("04-trust-up", 1), ("05-trust-first", 0),
    ("06-trust-after-2", 0), ("07-trust-after-2-later", 0), ("08-trust-first", 0), ("09-trust-on-yes", 1), ("12-trust-first", 0),
  ])
  func everyRealTrustCaptureOf2_1_319IsReadWithItsCursor(name: String, cursor: Int) throws {
    let rows = try S.rows(name)
    let d = try #require(DialogReader.read(rows: rows, escapedRows: try S.escaped(name)), "\(name)")
    #expect(d == DialogReader.Dialog(kind: .trust, subject: S.pathRow(rows), options: S.trustOptions, cursor: cursor))
    #expect(d.subject?.hasPrefix("/private/tmp/tcap-ny-proj.") == true && DialogReader.read(rows: rows) == d, "the same without the colours")
  }

  @Test(arguments: [0, 1])
  func theFolderQuestionHeadedTrustThisFolderIsReadAndNoOtherHeadingIs(cursor: Int) throws {
    let rows = try S.rows("trust-\(cursor)", in: "real-2.1.358-start")
    let d = DialogReader.read(rows: rows, escapedRows: try S.escaped("trust-\(cursor)", in: "real-2.1.358-start"))
    #expect(d == DialogReader.Dialog(kind: .trust, subject: "/private/tmp/p1b-tf/r-358-trust-120/work", options: S.trustOptions, cursor: cursor))
    #expect(KeyGuard.dialogLive(rows, .trust), "the key gate lets the answer through")
    for heading in [" Trust this folder", " Trust this folder? Yes", " Accessing workspace:\n Trust this folder?"] {
      let other = S.replacing(rows, where: { $0 == " Trust this folder?" }, with: heading.components(separatedBy: "\n"))
      #expect(DialogReader.read(rows: other) == nil, "\(heading)")
    }
  }

  @Test(arguments: [("trust-dialog", "/private/tmp/tsw/cap/proj"), ("trust-dialog-tcap", "/private/tmp/tcap/proj")])
  func theRealTrustCapturesOf2_1_318AreRead(name: String, path: String) throws {
    let d = try #require(DialogReader.read(rows: try RealScreens.rows(name)))
    #expect(d == DialogReader.Dialog(kind: .trust, subject: path, options: S.trustOptions, cursor: 0))
  }

  // MARK: MCP consent

  @Test(arguments: [
    ("20-mcp-first", 2), ("21-mcp-up", 1), ("22-mcp-up2", 0), ("23-mcp-down", 1), ("24-mcp-to-top", 1), ("27-mcp-first", 2),
    ("28-mcp-after-1", 2), ("29-mcp-after-1-later", 2),
  ])
  func everyRealMcpCaptureOf2_1_319IsReadWithItsCursor(name: String, cursor: Int) throws {
    let d = try #require(DialogReader.read(rows: try S.rows(name), escapedRows: try S.escaped(name)), "\(name)")
    #expect(d == DialogReader.Dialog(kind: .mcpConsent, subject: "harmless", options: S.mcpOptions, cursor: cursor))
  }

  @Test func theMcpQuestionThatEndsInEscToRejectIsReadAndBothAnswersHaveTheirKeysAndNoOtherQuestionMayEndSo() throws {
    let rows = try S.rows("mcp-2", in: "real-2.1.358-mcp")
    let d = try #require(DialogReader.read(rows: rows, escapedRows: try S.escaped("mcp-2", in: "real-2.1.358-mcp")))
    #expect(d == DialogReader.Dialog(kind: .mcpConsent, subject: "talos-app", options: S.mcpOptions, cursor: 2))
    #expect(DialogAnswer.plan(offered: d, fresh: d, choice: 0) == .keys([.up, .up, .enter]) && DialogAnswer.plan(offered: d, fresh: d, choice: 2) == .keys([.enter]))
    #expect(KeyGuard.dialogLive(rows, .mcpConsent), "the key gate lets the answer through")
    #expect(DialogReader.read(rows: rows.map { $0.replacingOccurrences(of: "esc to reject", with: "esc to reject all") }) == nil)
    let trust = try S.rows("01-trust-first").map { $0.replacingOccurrences(of: "Esc to cancel", with: "esc to reject") }
    #expect(DialogReader.read(rows: trust) == nil)
  }

  // MARK: login (kind only)

  @Test(arguments: [("login-not-logged-in", "real-2.1.318"), ("10-trust-after-enter", S.cap), ("11-trust-after-enter-later", S.cap), ("25-mcp-after-enter", S.cap), ("26-mcp-after-enter-later", S.cap)])
  func theRealNotLoggedInScreensReadAsLoginWithNoKeys(name: String, dir: String) throws {
    // the 2.1.318 captures are plain text only; the 2.1.319 ones have their colours too
    let d = try #require(DialogReader.read(rows: try S.rows(name, in: dir), escapedRows: dir == S.cap ? try S.escaped(name, in: dir) : nil), "\(name)")
    #expect(d == DialogReader.Dialog(kind: .login, subject: nil, options: [], cursor: nil))
  }

  // MARK: refusals

  @Test func theRealBypassDisclaimerIsReadWithNoSubjectAndItsTwoExactRows() throws {
    let rows = try RealScreens.rows("bypass-disclaimer")
    #expect(DialogMatcher.liveDialog(rows) == .bypassDisclaimer, "control: it is a known dialog")
    #expect(DialogReader.read(rows: rows) == DialogReader.Dialog(kind: .bypass, subject: nil, options: ["No, exit", "Yes, I accept"], cursor: 0))
  }

  @Test func aBypassDisclaimerWithAChangedExtraOrMissingRowIsNotReadSoNoCardAndNoKey() throws {
    let rows = try RealScreens.rows("bypass-disclaimer")
    #expect(DialogReader.read(rows: rows) != nil, "control")
    #expect(DialogReader.read(rows: S.replacing(rows, where: { $0 == "    Yes, I accept" }, with: ["    Yes, I accept everything"])) == nil)
    #expect(DialogReader.read(rows: S.replacing(rows, where: { $0 == "    Yes, I accept" }, with: ["    Yes, I accept", "    Maybe"])) == nil)
    #expect(DialogReader.read(rows: rows.filter { !$0.contains("Yes, I accept") }) == nil)
    // the title cut off the top of the screen
    #expect(DialogReader.read(rows: rows.filter { !$0.contains("WARNING: Claude Code running") }) == nil)
    // the same words quoted in a conversation: no frame rule, no cursor
    #expect(DialogReader.read(rows: ["⏺ the disclaimer says: WARNING: Claude Code running in Bypass Permissions mode", "  Yes, I accept"]) == nil)
  }

  @Test func theRealDevelopmentChannelsQuestionIsReadOffAPane() throws {
    let rows = try RealScreens.rows("dev-channels-capture", in: "real-dev-channels")
    #expect(DialogReader.read(rows: rows) == DialogReader.Dialog(kind: .devChannels, subject: "server:talos-app", options: ["I am using this for local development", "Exit"], cursor: 0))
  }

  @Test func aDevelopmentChannelsQuestionCutShortWithExtraRowsOrNoCursorIsNotRead() throws {
    let rows = try RealScreens.rows("dev-channels-capture", in: "real-dev-channels")
    #expect(DialogReader.read(rows: rows) != nil, "control")
    #expect(DialogReader.read(rows: rows.filter { !$0.contains("Channels:") }) == nil)
    #expect(DialogReader.read(rows: S.replacing(rows, where: { $0.contains("Channels:") }, with: [" Channels: server:talos-app,"])) == nil, "a dangling comma")
    #expect(DialogReader.read(rows: S.replacing(rows, where: { $0.contains("2. Exit") }, with: ["   2. Exit", "   3. Something else"])) == nil)
    #expect(DialogReader.read(rows: S.replacing(rows, where: { $0.contains("Channels:") }, with: [" Channels: server:a\u{2026}"])) == nil, "cut with an ellipsis")
    #expect(DialogReader.read(rows: rows.map { $0.replacingOccurrences(of: "❯ ", with: "  ") }) == nil, "no cursor")
    #expect(DialogReader.read(rows: rows.filter { !$0.contains("Enter to confirm") }) == nil, "no footer: not live")
  }

  /// A wrapped name is a subject only when the two halves join into a name the folder's own `.mcp.json` defines.
  @Test func aWrappedMcpServerNameIsReadOnlyWhenTheFoldersMcpJsonDefinesExactlyThatName() throws {
    let wrapped = S.replacing(try S.rows("20-mcp-first"), where: { $0.contains("New MCP server found") }, with: [
      "  New MCP server found in this project: a-very-long-na", "  me-that-wrapped",
    ])
    #expect(DialogReader.read(rows: wrapped, mcpNames: ["a-very-long-name-that-wrapped"])?.subject == "a-very-long-name-that-wrapped")
    for names in [[], ["other"], ["a-very-long-na"], ["a-very-long-name-that-wrapped-and-more"]] { #expect(DialogReader.read(rows: wrapped, mcpNames: names)?.subject == nil, "\(names)") }
    #expect(DialogReader.read(rows: try S.rows("20-mcp-first"), mcpNames: ["not-it"])?.subject == "harmless", "a name on one row comes from the screen")
  }

  @Test func screensThatAreNotTheseDialogsAreNeverRead() throws {
    let positives: Set<String> = ["trust-dialog", "trust-dialog-tcap", "mcp-consent", "login-not-logged-in", "bypass-disclaimer"]
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Fixtures/real-2.1.318")
    let names = try FileManager.default.contentsOfDirectory(atPath: dir.path).filter { $0.hasSuffix(".txt") }.map { String($0.dropLast(4)) }
    #expect(names.count > 30, "control: the captures were found")
    for name in names where !positives.contains(name) {
      #expect(DialogReader.read(rows: try RealScreens.rows(name)) == nil, "\(name)")
    }
    // after the dialog is answered "No, exit" Claude is gone: an empty pane
    for name in ["13-trust-after-no", "14-trust-after-no-later"] { #expect(DialogReader.read(rows: try S.rows(name)) == nil, "\(name)") }
  }

  @Test func theInputBoxAndUnknownSelectsAreNeverRead() throws {
    for name in ["empty-input", "draft-input", "idle-input-auto", "bash-permission", "write-permission", "askuser-select", "perm-askuserquestion"] {
      #expect(DialogReader.read(rows: try RealScreens.rows(name)) == nil, "\(name)")
    }
    #expect(DialogReader.read(rows: []) == nil)
  }

  /// SYNTHETIC: the trust path wrapped over two rows is a subject only when it is exactly the folder the Mac started the session in.
  @Test func aWrappedPathIsNoSubjectAndNeverAPartialOne() throws {
    let rows = try S.rows("01-trust-first")
    let path = try #require(S.pathRow(rows))
    let wrapped = S.replacing(rows, where: { $0.hasPrefix(" /private/tmp/tcap") }, with: [" " + path.prefix(12), " " + path.dropFirst(12)])
    #expect(DialogReader.read(rows: wrapped) == DialogReader.Dialog(kind: .trust, subject: nil, options: S.trustOptions, cursor: 0))
    #expect(DialogReader.read(rows: wrapped, folders: ["/other", path])?.subject == path)
    for other in [String(path.prefix(12)), path + "x", "/x" + path] { #expect(DialogReader.read(rows: wrapped, folders: [other])?.subject == nil) }
  }

  @Test func theQuestionAboutSeveralServersWaitsForThePersonAndIsNeverOfferedForATap() throws {
    let rows = try S.rows("servers", in: "real-2.1.358-start")
    #expect(DialogMatcher.liveScreen(rows) == .mcpConsent && DialogReader.read(rows: rows) == nil && KeyGuard.selectUp(rows))
    #expect(WorkerNotice.line(screen: .mcpConsent).contains(MacWords.agentScreenPath), "the thread says where to answer")
    #expect(DialogMatcher.liveDialog(rows.filter { !$0.contains("new MCP servers") }) == .none, "the footer alone is no question")
  }

  /// SYNTHETIC: a row touching the options that is not one of them (a wrapped label, an inserted line), two options that read the same, and
  /// anything after the footer: a select we can't read.
  @Test func aRowThatDoesNotBelongRefuses() throws {
    let mcp = try S.rows("20-mcp-first"), trust = try S.rows("01-trust-first")
    for near in [["    Use this MCP server", "  continued here"], ["  a note", "    Use this MCP server"]] {
      #expect(DialogReader.read(rows: S.replacing(mcp, where: { $0 == "    Use this MCP server" }, with: near)) == nil)
    }
    #expect(DialogReader.read(rows: S.replacing(trust, where: { $0 == "   Yes, I trust this folder" }, with: ["   No, exit"])) == nil)
    #expect(DialogReader.read(rows: trust + [" and then more text"]) == nil)
  }

  // MARK: the colours

  @Test func colourRowsFromAnotherFrameRefuse() throws {
    // plain: the cursor on "No, exit"; colours: the cursor on "Yes"
    #expect(DialogReader.read(rows: try S.rows("01-trust-first"), escapedRows: try S.escaped("02-trust-down")) == nil)
    #expect(DialogReader.read(rows: try S.rows("01-trust-first"), escapedRows: []) == nil)
  }

  /// SYNTHETIC: the highlighted row must be the coloured one, and no other row may be.
  @Test func theCursorRowMustBeTheColouredOneAndTheOthersPlain() throws {
    let rows = try S.rows("01-trust-first")
    let esc = try S.escaped("01-trust-first")
    #expect(DialogReader.read(rows: rows, escapedRows: esc) != nil, "control")
    let uncoloured = esc.map { $0.replacingOccurrences(of: "\u{1B}[38;5;153m", with: "") }
    #expect(DialogReader.read(rows: rows, escapedRows: uncoloured) == nil, "no colour on the cursor row")
    let both = esc.map { $0.replacingOccurrences(of: "   Yes, I trust this folder", with: "   \u{1B}[38;5;153mYes, I trust this folder") }
    #expect(DialogReader.read(rows: rows, escapedRows: both) == nil, "a second coloured row")
    let dim = esc.map { $0.replacingOccurrences(of: "   Yes, I trust this folder", with: "   \u{1B}[2mYes, I trust this folder") }
    #expect(DialogReader.read(rows: rows, escapedRows: dim) == nil, "a dim option")
  }

  // MARK: a wrapped option

  /// SYNTHETIC: an option label that wraps onto an aligned continuation row reads as two options if it is read at all. The long first row
  /// is what gives it away, so the dialog is refused.
  @Test func aLabelWrappedOverTwoRowsRefusesTheDialog() throws {
    let rows = try S.rows("20-mcp-first")
    let long = "    Use this and all future MCP servers in this project and every other project on this computer too"
    let wrapped = S.replacing(rows, where: { $0.contains("Use this and all future") }, with: [long, "    as well"])
    #expect(DialogMatcher.liveDialog(wrapped) == .mcpConsent, "control: it still counts as the MCP dialog")
    #expect(DialogReader.read(rows: wrapped) == nil)
    let oneRow = S.replacing(rows, where: { $0.contains("Use this and all future") }, with: [long])
    #expect(DialogReader.read(rows: oneRow) == nil, "a label that long is not one of the dialogs captured")
  }

  // MARK: character for character

  @Test func textIsComparedByUnicodeScalarsNotCanonicalEquivalence() {
    let composed = "caf\u{E9}", decomposed = "cafe\u{301}"
    #expect(composed == decomposed, "control: Swift's == treats these as the same")
    #expect(!ExactText.equal(composed, decomposed))
    #expect(ExactText.equal(composed, "caf\u{E9}"))
    #expect(!ExactText.equal([composed], [decomposed]) && ExactText.equal([composed, "x"], [composed, "x"]))
    #expect(!ExactText.equal(Optional(composed), Optional(decomposed)) && ExactText.equal(String?.none, String?.none) && !ExactText.equal(Optional("a"), nil))
  }
}
