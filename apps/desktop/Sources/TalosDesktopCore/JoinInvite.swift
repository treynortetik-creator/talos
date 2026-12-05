import Foundation

/// What the Join field holds, read for the screen: the host to confirm, the arguments of the command, and nothing that could print a code.
public enum JoinInvite {
  public struct Plan: Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    /// The link, rebuilt from what was read: `https://<host>/join#c=<code>` (the two-part form, a host and a code, is rebuilt into the same).
    let link: String
    /// `host` or `host:port`, lowercase: what the owner is asked to confirm.
    public let host: String

    init(link: String, host: String) {
      self.link = link
      self.host = host
    }

    public var confirmLine: String { JoinCopy.confirm(host: host) }

    /// The arguments after `talos-app`: the invite is NOT among them (a code in the arguments shows in `ps`); `-` says "read it from standard
    /// input". `--replace` only after the owner said yes to switching (the command asks first, and never accepts it on a first try from here).
    public func arguments(replace: Bool = false) -> [String] {
      var a = ["join", "--link", "-"]
      if replace { a.append("--replace") }
      return a + ["--json"]
    }

    /// What goes to the command's standard input: the link and the newline it returns at.
    public var input: String { link + "\n" }

    /// The invite code, for taking it out of text.
    public var secrets: [String] { InviteInput.parse(link)?.code.map { [$0] } ?? [] }

    /// A plan prints as its host: the code is never in a log line, a test report or a debugger.
    public var description: String { "JoinPlan(\(host))" }
    public var debugDescription: String { description }
  }

  public static let undoArguments = ["join", "--undo", "--json"]
  /// Stands alone: no invite, no --replace, no --undo.
  public static let discardArguments = ["join", "--discard-unfinished", "--json"]

  public enum Reading: Equatable, Sendable {
    case empty
    /// Text, but not an invite and not a server address.
    case notALink
    /// A server address with no code in it.
    case noCode(host: String)
    case ready(Plan)
  }

  /// The pasted text, read. A link (any scheme-less, quoted or linkified form `InviteInput.parse` reads), or a bare host and a code
  /// separated by a space.
  public static func read(_ pasted: String) -> Reading {
    if pasted.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{200B}\u{FEFF}"))).isEmpty { return .empty }
    if let p = InviteInput.parse(pasted) {
      guard let code = p.code else { return .noCode(host: p.host) }
      return .ready(Plan(link: "\(p.origin)/join#c=\(code)", host: p.host))
    }
    let parts = pasted.split(whereSeparator: { $0.isWhitespace })
    if parts.count == 2, let h = InviteInput.parse(String(parts[0])), h.code == nil {
      let code = String(parts[1]).trimmingCharacters(in: CharacterSet(charactersIn: "\"'\u{201C}\u{201D}\u{2018}\u{2019}<>().,;:!?"))
      if InviteInput.isCode(code) { return .ready(Plan(link: "\(h.origin)/join#c=\(code)", host: h.host)) }
    }
    return .notALink
  }
}

/// Takes the invite code out of any text that may be logged, shown or copied.
public enum JoinRedact {
  public static let mark = "[code hidden]"

  /// `#c=<code>` in a link, `--code <code>` in an argument list, and every code in `secrets` wherever it stands.
  public static func text(_ s: String, secrets: [String] = []) -> String {
    var t = s
    for code in secrets where code.count >= 8 { t = t.replacingOccurrences(of: code, with: mark) }
    t = t.replacingOccurrences(of: "#[cC]=[^\\s\"'&#]*", with: "#c=" + mark, options: .regularExpression)
    t = t.replacingOccurrences(of: "(--code)([ =])[^\\s]+", with: "$1$2" + mark, options: .regularExpression)
    return t
  }
}
