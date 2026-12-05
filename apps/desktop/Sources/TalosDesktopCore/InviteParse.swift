import Foundation

/// The strict reader of an invite, the Swift twin of `parseInvite` in packages/protocol/src/invite.ts. Both read the same vectors
/// (packages/protocol/test-vectors/invite-parse.json). It drives what the Join screen says while someone types; the CLI still judges
/// the text it is given, so a disagreement can only change a message, never let a bad invite through.
extension InviteInput {
  public struct Parsed: Equatable, Sendable {
    /// `host` or `host:port`, lowercase, the default port dropped.
    public var host: String
    /// `https://<host>`, or `http://<host>` for a loopback host only.
    public var origin: String
    /// The code of `#c=<code>`, nil when the text named a server only.
    public var code: String?
    /// Plain http or a loopback host: a developer's own server. The CLI refuses it unless told it is a developer build.
    public var devOnly: Bool
  }

  /// A join code: 16 to 128 of A-Z a-z 0-9 _ - .
  public static func isCode(_ s: String) -> Bool {
    guard (16...128).contains(s.utf8.count) else { return false }
    return s.unicodeScalars.allSatisfy { c in
      (0x41...0x5A).contains(c.value) || (0x61...0x7A).contains(c.value) || (0x30...0x39).contains(c.value) || c == "_" || c == "-"
    }
  }

  private static let invisible = "\u{200B}\u{200C}\u{200D}\u{2060}\u{FEFF}"
  private static let leadSet = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'\u{201C}\u{201D}\u{2018}\u{2019}<(" + invisible))
  private static let trailSet = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'\u{201C}\u{201D}\u{2018}\u{2019}>).,;:!?" + invisible))

  /// The invite in `text`, or nil. Wrappers and trailing punctuation come off in any order until nothing moves.
  public static func parse(_ text: String) -> Parsed? {
    guard text.utf16.count <= 2048 else { return nil }
    var s = text
    while true {
      var u = Substring(s).unicodeScalars
      while let f = u.first, leadSet.contains(f) { u.removeFirst() }
      while let l = u.last, trailSet.contains(l) { u.removeLast() }
      let next = String(u)
      if next == s { break }
      s = next
    }
    // ASCII only, no space inside, no percent escape: nothing a URL reader would rewrite
    guard !s.isEmpty, !s.contains("%"), s.unicodeScalars.allSatisfy({ (0x21...0x7E).contains($0.value) }) else { return nil }
    var rest = Substring(s)
    var scheme = "https"
    if let r = rest.range(of: "://") {
      let name = rest[..<r.lowerBound]
      guard !name.isEmpty, name.unicodeScalars.allSatisfy({ $0.properties.isAlphabetic && $0.isASCII }) else { return nil }
      scheme = name.lowercased()
      rest = rest[r.upperBound...]
    }
    guard scheme == "https" || scheme == "http" else { return nil }
    var fragment: Substring?
    if let h = rest.firstIndex(of: "#") {
      fragment = rest[rest.index(after: h)...]
      rest = rest[..<h]
    }
    guard !rest.contains("?"), !rest.contains("@") else { return nil }
    var authority = rest
    var path: Substring?
    if let slash = rest.firstIndex(of: "/") {
      authority = rest[..<slash]
      path = rest[slash...]
    }
    if let path, !["/", "/join", "/join/"].contains(path.lowercased()) { return nil }
    guard !authority.isEmpty else { return nil }
    var code: String?
    if let fragment {
      guard fragment.hasPrefix("c=") else { return nil }
      let c = String(fragment.dropFirst(2))
      guard isCode(c) else { return nil }
      code = c
    }
    // host and port
    var hostname: String
    var portText = Substring("")
    if authority.hasPrefix("[") {
      guard let close = authority.firstIndex(of: "]") else { return nil }
      hostname = String(authority[...close]).lowercased()
      let tail = authority[authority.index(after: close)...]
      if !tail.isEmpty {
        guard tail.hasPrefix(":") else { return nil }
        portText = tail.dropFirst()
      }
    } else if let colon = authority.firstIndex(of: ":") {
      hostname = String(authority[..<colon]).lowercased()
      portText = authority[authority.index(after: colon)...]
    } else {
      hostname = String(authority).lowercased()
    }
    guard validHost(hostname) else { return nil }
    var port: Int?
    if !portText.isEmpty {
      guard portText.allSatisfy({ $0.isASCII && $0.isNumber }), portText.count <= 6, let p = Int(portText), (1...65535).contains(p) else { return nil }
      port = p
    }
    if scheme == "http", !isLoopback(hostname) { return nil }  // plain http would carry the code in the clear
    if port == (scheme == "https" ? 443 : 80) { port = nil }
    let host = hostname + (port.map { ":\($0)" } ?? "")
    return Parsed(host: host, origin: "\(scheme)://\(host)", code: code, devOnly: scheme == "http" || isLoopback(hostname))
  }

  private static func isLoopback(_ h: String) -> Bool { h == "localhost" || h == "127.0.0.1" || h == "[::1]" }

  private static func validHost(_ h: String) -> Bool {
    if h.hasPrefix("[") { return h == "[::1]" }  // no other IPv6 literal is a Talos server name
    guard h.utf8.count <= 253 else { return false }
    let labels = h.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
    // a name ending in a number is an address (127.1, 0x7f.0.0.1, 2130706433): only the plain loopback one passes
    if let last = labels.last, last.allSatisfy({ $0.isNumber }) || last.hasPrefix("0x") { return h == "127.0.0.1" }
    if labels.count < 2 { return h == "localhost" }
    return labels.allSatisfy(validLabel)
  }

  private static func validLabel(_ l: String) -> Bool {
    let u = Array(l.unicodeScalars)
    func ok(_ c: Unicode.Scalar, edge: Bool) -> Bool {
      (0x61...0x7A).contains(c.value) || (0x30...0x39).contains(c.value) || (!edge && c == "-")
    }
    guard (1...63).contains(u.count), ok(u[0], edge: true), ok(u[u.count - 1], edge: true) else { return false }
    return u.allSatisfy { ok($0, edge: false) }
  }
}
