import Foundation

/// Reads what `talos-app enroll --label "Mac app"` prints (apps/bridge/src/cli-main.ts cmdEnroll):
///
///     Open this link on the device you want to add (it works once, for 10 minutes):
///     https://<relay>/enroll#<code>
///     For the Talos phone app: https://<relay>/enroll#<code>&fp=<this Mac's key fingerprint>   (when the relay can check it)
///     This link works until: <ISO time>
///     Waiting for the device… (Ctrl-C to stop; …)
///
/// then, once the page registers the device, `Pin "<the device's own name>" [four words]? [y/N]` for the owner to answer in the pane.
public struct EnrollOutput: Sendable {
  public enum Result: Equatable, Sendable {
    case none
    case code(String)
    /// More than one enrollment link in the output: sends nothing (a stale or mixed-up pane must not pair the wrong code).
    case ambiguous
  }

  private var buffer = ""
  private var seen = Set<String>()
  private var fingerprints = Set<String>()
  private var names = Set<String>()
  /// The labels in front of the two extra lines, exactly as the program prints them (enroll-cli.ts).
  static let phoneLabel = "For the Talos phone app: "
  static let nameLabel = "Mac name for the Talos phone app: "
  static let expiryLabel = "This link works until: "
  /// When the program says the link stops working. nil: an older program that does not say.
  public private(set) var expiresAt: Date?
  public private(set) var result: Result = .none
  public let relay: RelayOrigin?

  public init(relay: RelayOrigin?) { self.relay = relay }

  /// The Mac's key fingerprint the iPhone app needs in the QR. nil: the program gave none (the code still works in a browser).
  public var fingerprint: String? {
    guard case .code = result else { return nil }
    return fingerprints.first
  }

  /// Exactly 43 base64url characters (packages/protocol/src/enroll-link.ts ENROLL_FP); anything else never reaches a QR.
  static func isFingerprint(_ s: String) -> Bool {
    s.utf8.count == 43 && s.utf8.allSatisfy {
      ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || $0 == 45 || $0 == 95
    }
  }

  /// What the program writes for the Mac's name (enroll-link.ts): only characters that never need escaping or encoding survive, and at
  /// most 40 characters of any kind, so at most 480 bytes. Anything else is left out of the link; the link still works.
  static func isEncodedName(_ s: String) -> Bool {
    !s.isEmpty && s.utf8.count <= 480 && s.utf8.allSatisfy {
      ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) || ($0 >= 48 && $0 <= 57) || "-_.!~*'()%".utf8.contains($0)
    }
  }

  /// The Mac's name as the program wrote it into the phone link (still percent-encoded), when it gave exactly one.
  public var macNameEncoded: String? {
    guard case .code = result, names.count == 1 else { return nil }
    return names.first
  }

  static func date(_ s: String) -> Date? {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.date(from: s)
  }

  /// Feed raw pty bytes as text. Escape sequences are stripped; a link split across chunks is joined.
  public mutating func feed(_ chunk: String) {
    buffer += EnrollOutput.stripEscapes(chunk)
    if buffer.count > 20_000 { buffer = String(buffer.suffix(8_000)) }
    scan()
  }

  /// Feed the whole terminal screen (rows already joined where the terminal wrapped a long link). Replaces the buffer,
  /// keeps what was already seen, so reading the same screen again changes nothing.
  public mutating func replace(screen: String) {
    buffer = EnrollOutput.stripEscapes(screen)
    scan()
  }

  private mutating func scan() {
    for raw in buffer.split(whereSeparator: \.isNewline) {
      let line = String(raw).trimmingCharacters(in: .whitespaces)
      if line.hasPrefix(Self.expiryLabel) {
        if expiresAt == nil { expiresAt = Self.date(String(line.dropFirst(Self.expiryLabel.count))) }
        continue
      }
      if line.hasPrefix(Self.nameLabel) {
        // the Mac's name for the phone's list, as the program wrote it (percent-encoded); it never decides anything
        let encoded = String(line.dropFirst(Self.nameLabel.count))
        if Self.isEncodedName(encoded) { names.insert(encoded) }
        continue
      }
      if line.hasPrefix(Self.phoneLabel) {
        readPhoneLink(String(line.dropFirst(Self.phoneLabel.count)))
        continue
      }
      guard let r = line.range(of: "/enroll#") else { continue }
      // the link must start the line: scheme://host[:port]/enroll#<code>
      let head = String(line[..<r.lowerBound])
      let tail = String(line[r.upperBound...])
      guard let origin = RelayOrigin(head), let code = EnrollCode.normalize(tail) else { continue }
      if let relay, origin != relay { continue }  // a link for another relay is not ours
      seen.insert(code)
    }
    if seen.count > 1 || fingerprints.count > 1 { result = .ambiguous } else if let c = seen.first, result == .none { result = .code(c) }
  }

  /// `<our relay>/enroll#<code>&fp=<fingerprint>`, whole and nothing else (a line still being printed is not whole yet). Its code counts
  /// like the plain link's, so two lines that disagree send nothing.
  private mutating func readPhoneLink(_ text: String) {
    guard let relay, let r = text.range(of: "/enroll#"), RelayOrigin(String(text[..<r.lowerBound])) == relay else { return }
    let parts = String(text[r.upperBound...]).components(separatedBy: "&fp=")
    guard parts.count == 2, let code = EnrollCode.normalize(parts[0]), Self.isFingerprint(parts[1]) else { return }
    seen.insert(code)
    fingerprints.insert(parts[1])
  }

  public static func stripEscapes(_ s: String) -> String {
    var out = ""
    var it = s.unicodeScalars.makeIterator()
    while let c = it.next() {
      if c == "\u{1B}" {
        guard let n = it.next() else { break }
        if n == "[" {
          while let x = it.next() { if (0x40...0x7E).contains(x.value) { break } }
        } else if n == "]" {
          while let x = it.next() { if x == "\u{07}" { break } }
        }
        continue
      }
      if c == "\r" { out.unicodeScalars.append("\n"); continue }
      if c.value < 0x20 && c != "\n" && c != "\t" { continue }
      out.unicodeScalars.append(c)
    }
    return out
  }
}

/// `talos-app devices` output: `<id>  pinned  <name>  [words]  <time>` or `<id>  REVOKED  <name> …`.
public enum DevicesList {
  public struct Entry: Equatable, Sendable {
    public var id: String
    public var name: String
    public var pinned: Bool
  }

  public static func parse(_ text: String) -> [Entry] {
    var out: [Entry] = []
    for raw in text.split(whereSeparator: \.isNewline) {
      let cols = raw.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
      guard cols.count == 3, isDeviceId(String(cols[0])) else { continue }
      let state = cols[1]
      guard state == "pinned" || state == "REVOKED" else { continue }
      var rest = String(cols[2]).trimmingCharacters(in: .whitespaces)
      if let b = rest.range(of: "  [") { rest = String(rest[..<b.lowerBound]) }
      out.append(Entry(id: String(cols[0]), name: rest.trimmingCharacters(in: .whitespaces), pinned: state == "pinned"))
    }
    return out
  }

  /// `^d_[a-z2-7]{20}$` (packages/protocol/src/ids.ts DeviceId): the only shape that ever reaches an argv.
  public static func isDeviceId(_ s: String) -> Bool {
    guard s.hasPrefix("d_"), s.count == 22 else { return false }
    return s.dropFirst(2).allSatisfy { ("a"..."z").contains($0) || ("2"..."7").contains($0) }
  }

  /// Ids "Forget this Mac" revokes: the live devices this app named "Mac app". Never anything else.
  public static func macAppIds(_ entries: [Entry], name: String = "Mac app") -> [String] {
    entries.filter { $0.pinned && $0.name == name }.map(\.id)
  }
}

/// The question `talos-app enroll` asks once the device has used the link: `Pin "<its name>" [four words]? [y/N] `
/// (apps/bridge/src/enroll-cli.ts promptPending). Read from the process's own output, nowhere else.
public enum PinPrompt: Equatable, Sendable {
  /// Nothing like the question yet.
  case none
  /// The line has started but is not whole (no four words, or no `[y/N]` yet): never confirmable.
  case partial
  /// The whole question, for a device name we take, with exactly four plain words.
  case ready([String])
  /// The program said the question was withdrawn (another device used the code, or it timed out): nothing to answer.
  case withdrawn
  /// The program already took an answer (typed in the details pane, or ours).
  case answered
  /// The device was paired before and proved its key: it signed in again, nothing was asked and nothing is to be answered.
  case signedInAgain

  /// How that line starts (apps/bridge/src/enroll-cli.ts SIGNED_IN_AGAIN_TEXT).
  public static let signedInAgainHead = "Already paired: "

  /// How every question starts, whatever the name (enroll-cli.ts promptPending).
  private static let start = "Pin \"".unicodeScalars

  private static func lines(_ screen: String) -> [String] {
    EnrollOutput.stripEscapes(screen).split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
  }

  /// Whether the program has asked about any device at all, readable or not: some device used the code.
  public static func asked(screen: String) -> Bool {
    lines(screen).contains { $0.unicodeScalars.starts(with: start) }
  }

  /// The newest `Pin "<name>" [...]` line on the screen decides; what follows it can withdraw or close it.
  /// `name`: the only device name that counts. nil: any name, for a phone, which chooses its own ("iPhone (Home Screen)"). The name is a
  /// stranger's text, but the program lets no quote into it (enrollment.ts cleanDeviceName), so the first quote ends it and nothing inside it
  /// can pose as the words. Read by Unicode scalar: a combining mark next to a quote is one Character with it and would hide the quote.
  public static func read(screen: String, name: String? = SignInHelp.label) -> PinPrompt {
    let lines = Self.lines(screen)
    guard let at = lines.lastIndex(where: { $0.unicodeScalars.starts(with: start) }) else {
      return lines.contains { $0.hasPrefix(signedInAgainHead) } ? .signedInAgain : .none
    }
    for after in lines[(at + 1)...] {
      if after.hasPrefix(signedInAgainHead) { return .signedInAgain }
      if after.contains("was withdrawn") { return .withdrawn }
      if after.hasPrefix("Answered ") { return .answered }
    }
    let named = lines[at].unicodeScalars.dropFirst(start.count)
    guard let quote = named.firstIndex(of: "\"") else { return .partial }
    if let name, !named[..<quote].elementsEqual(name.unicodeScalars) { return .none }
    let line = String(named[quote...].dropFirst())  // ` [four words]? [y/N]`, all of it the program's own
    guard line.hasPrefix(" [") else { return " [".hasPrefix(line) ? .partial : .none }
    // the line may carry the answer typed after the question
    guard let close = line.range(of: "]? [y/N]") else { return .partial }
    let inner = line[..<close.lowerBound].dropFirst(2)
    let words = inner.split(separator: " ", omittingEmptySubsequences: false).map(String.init)
    // only real PGP words, each from its own list by position (enroll-cli.ts plainWords): anything else is no question of ours
    guard PgpWords.isPlain(words) else { return .none }
    if line[close.upperBound...].trimmingCharacters(in: .whitespaces).isEmpty == false { return .answered }
    return .ready(words)
  }
}

/// One pairing run: hands the code to the page exactly once, and never when the output was ambiguous. Then, for the app's own
/// enroll, holds the owner's answer to the four words: confirmable only from a whole question, only once, only after the
/// program's own read delay (an answer sooner than that is a no to it), never after it was withdrawn or timed out.
public struct PairingSession: Sendable {
  public private(set) var output: EnrollOutput
  public private(set) var sent = false
  public private(set) var pin: PinPrompt = .none
  /// When the current four words were first seen whole.
  public private(set) var readySince: Date?
  /// The owner answered (yes or no): once only.
  public private(set) var answered: Bool?

  /// What the bytes to the child are: `y` and Return; `n` and Return.
  public static let yesBytes: [UInt8] = [0x79, 0x0d]
  public static let noBytes: [UInt8] = [0x6e, 0x0d]
  /// The enroll program treats an answer sooner than 0.5 s after the question as a no (enroll-cli.ts READ_MS).
  public static let defaultReadDelay: TimeInterval = 0.7
  /// The program withdraws the question after 60 s (enroll-cli.ts PIN_WAIT_MS); the app stops offering it a little sooner.
  public static let defaultPinWait: TimeInterval = 55

  /// How long the words must have been up before Confirm works, and how long they stay confirmable (tests shorten both).
  public var readDelay = PairingSession.defaultReadDelay
  public var pinWait = PairingSession.defaultPinWait

  /// The program asked about a device at some point, readable or not: the code is used, so it is never replaced by itself.
  public private(set) var asked = false

  /// The device name the program must ask about (`Pin "<name>" [...]`): "Mac app" for this Mac. nil: any, for a phone (it names itself).
  public let deviceName: String?

  public init(relay: RelayOrigin?, deviceName: String? = SignInHelp.label) {
    output = EnrollOutput(relay: relay)
    self.deviceName = deviceName
  }

  /// When the code was first read off the screen.
  private var codeSeenAt: Date?
  /// A code lives 10 minutes from when it was made, a moment before it was read here (enroll-cli.ts CODE_MS).
  static let codeLife: TimeInterval = 10 * 60

  /// When the code stops working: what the program printed, and never later than a code can live. A program that prints no time made
  /// the code up to a few seconds before it was read here, so then it is called over a little early, never late.
  public var expiresAt: Date? {
    guard let codeSeenAt else { return nil }
    let latest = codeSeenAt.addingTimeInterval(Self.codeLife)
    return output.expiresAt.map { min($0, latest) } ?? latest.addingTimeInterval(-5)
  }

  /// The one-use link a device opens (`https://<relay>/enroll#<code>`), once the program has printed exactly one. With the Mac's key
  /// fingerprint (`&fp=`) when the program gave it: the iPhone app takes no link without it, and a browser ignores it.
  public var link: String? {
    guard let relay = output.relay, case .code(let c) = output.result else { return nil }
    return relay.url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) + "/enroll#" + c
      + (output.fingerprint.map { "&fp=" + $0 + (output.macNameEncoded.map { "&name=" + $0 } ?? "") } ?? "")
  }

  /// The code to send to the page now, or nil (nothing yet, already sent, or two different links were seen).
  public mutating func update(screen: String, now: Date = Date()) -> String? {
    output.replace(screen: screen)
    if PinPrompt.asked(screen: screen) { asked = true }
    var out: String?
    if !sent, case .code(let c) = output.result {
      sent = true
      codeSeenAt = now
      out = c
    }
    if sent, answered == nil {
      let read = PinPrompt.read(screen: screen, name: deviceName)
      if case .ready(let w) = read {
        if case .ready(let old) = pin, old == w {} else { readySince = now }  // new words: the read delay starts again
      } else {
        readySince = nil
      }
      pin = read
    }
    return out
  }

  public var ambiguous: Bool { output.result == .ambiguous }

  /// The four words to show, only while they can be confirmed (whole, not answered, not out of time).
  public func words(now: Date = Date()) -> [String]? {
    guard answered == nil, case .ready(let w) = pin, let since = readySince, now.timeIntervalSince(since) < pinWait else { return nil }
    return w
  }

  /// Whether Confirm does anything now.
  public func confirmable(now: Date = Date()) -> Bool {
    guard words(now: now) != nil, let since = readySince else { return false }
    return now.timeIntervalSince(since) >= readDelay
  }

  /// True exactly once, and only when confirmable: the caller then writes `yesBytes`.
  public mutating func confirm(now: Date = Date()) -> Bool {
    guard confirmable(now: now) else { return false }
    answered = true
    return true
  }

  /// True when a `no` should be written (a whole question is open and nothing was answered yet); marks the run answered either way.
  public mutating func decline() -> Bool {
    defer { if answered == nil { answered = false } }
    guard answered == nil, case .ready = pin else { return false }
    return true
  }
}

public enum ScreenText {
  /// Terminal rows to text; a row the terminal wrapped (`isWrapped`) continues the previous one, so a long link stays whole.
  public static func join(_ rows: [(text: String, wrapped: Bool)]) -> String {
    var out: [String] = []
    for r in rows {
      if r.wrapped, !out.isEmpty { out[out.count - 1] += r.text } else { out.append(r.text) }
    }
    return out.joined(separator: "\n")
  }
}
