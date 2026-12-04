import Foundation

/// The invite field of the Join screen (a link the server's owner sent). Pasting through Notes or Messages wraps the text in curly quotes,
/// adds spaces, and drops the `https://` of a link. Only this field is forgiving; a folder is picked, never typed, and path punctuation is
/// never stripped (it can be part of a valid name).
public enum InviteInput {
  /// Quotes pasted text may be wrapped in: straight, curly, angle and low-9 forms.
  private static let wrappers = CharacterSet(charactersIn: "\"'`\u{201C}\u{201D}\u{2018}\u{2019}\u{201E}\u{201A}\u{00AB}\u{00BB}\u{2039}\u{203A}<>")

  /// The link to use, or nil when what was pasted is not a link to a host. A bare host gets `https://`; the `#fragment` (the invite's
  /// code) is kept exactly. Only http and https are accepted.
  public static func normalize(_ pasted: String) -> String? {
    var s = pasted.trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "\u{00A0}\u{200B}\u{FEFF}")))
    while let f = s.unicodeScalars.first, wrappers.contains(f) { s.removeFirst() }
    while let l = s.unicodeScalars.last, wrappers.contains(l) { s.removeLast() }
    s = s.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !s.isEmpty, !s.contains(where: { $0.isWhitespace }) else { return nil }
    if !s.contains("://") { s = "https://" + s }
    guard let c = URLComponents(string: s), let scheme = c.scheme?.lowercased(), ["https", "http"].contains(scheme),
      let host = c.host, !host.isEmpty, c.user == nil, c.password == nil
    else { return nil }
    return s
  }
}
