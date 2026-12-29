import UniformTypeIdentifiers

/// Which shared items are files. A file from Files carries a file link next to its text type, so the link wins; text
/// from Notes or Messages has no file link and stays text.
public enum ShareKind {
    public static func isFile(_ identifiers: [String]) -> Bool {
        let types = identifiers.compactMap { UTType($0) }
        let has = { (t: UTType) in types.contains { $0.conforms(to: t) } }
        if has(.fileURL) { return true }
        if has(.plainText) || has(.text) { return false }
        if has(.url) { return false }
        return has(.image) || has(.movie) || has(.pdf) || has(.data)
    }

    /// The type to load the file as: never the file link itself.
    public static func fileType(_ identifiers: [String]) -> UTType {
        identifiers.compactMap { UTType($0) }.first { ($0.conforms(to: .data) || $0.conforms(to: .image)) && !$0.conforms(to: .url) } ?? .data
    }
}
