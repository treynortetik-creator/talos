import Foundation

/// Only the selected server's window may pick up these drafts. Nothing from the page chooses a path or an address.
public struct ServerDraftFile: Codable, Sendable {
  public struct Row: Codable, Hashable, Sendable {
    let id: String
    let name: String
    let text: String
  }

  public struct Snapshot: Decodable, Sendable {
    public let rows: [Row]
    private let photos: Int
    private let files: Int

    public var note: String? {
      let counts = [(photos, "photo"), (files, "file")].compactMap { count, noun in
        count > 0 ? "\(count) \(noun)\(count == 1 ? "" : "s")" : nil
      }
      guard !counts.isEmpty else { return nil }
      let one = (photos == 1 && files == 0) || (files == 1 && photos == 0)
      return "\(counts.joined(separator: " and ")) you haven't sent \(one ? "doesn't" : "don't") come along. Your words do."
    }
  }

  private static let limit = 4 * 1024 * 1024
  private static func path(_ home: String) -> String { home + "/unsent-drafts.json" }
  public let id: String
  public let target: String
  public let rows: [Row]

  public init(target: RelayOrigin, rows: [Row]) {
    id = UUID().uuidString
    self.target = target.originText
    self.rows = rows
  }

  public static func snapshot(_ text: String) -> Snapshot? {
    guard text.utf8.count <= limit else { return nil }
    return try? JSONDecoder().decode(Snapshot.self, from: Data(text.utf8))
  }

  public static func read(home: String) throws -> ServerDraftFile? {
    switch SmallFile.read(path: path(home), maxBytes: limit) {
    case .absent: return nil
    case .invalid: throw POSIXError(.EIO)
    case .data(let data): return try JSONDecoder().decode(Self.self, from: data)
    }
  }

  public func save(home: String) throws {
    let data = try JSONEncoder().encode(self)
    guard data.count <= Self.limit else { throw POSIXError(.EFBIG) }
    try AtomicFile.write(data, to: Self.path(home), mode: 0o600)
  }

  /// File operations run in order, away from the window. A wipe also clears unreadable files.
  public actor Store {
    public func read(home: String) -> ServerDraftFile? { try? ServerDraftFile.read(home: home) }

    public func carry(home: String, target: RelayOrigin, rows: [Row]) throws {
      try Task.checkCancellation()
      let old = read(home: home)  // one that can't be read counts as none, or no later move would work
      let incoming = Set(rows)
      let combined = (old?.rows.filter { !incoming.contains($0) } ?? []) + rows
      try Task.checkCancellation()
      if !combined.isEmpty { try ServerDraftFile(target: target, rows: combined).save(home: home) }
    }

    public func clear(home: String, matching id: String? = nil) {
      if let id, read(home: home)?.id != id { return }
      unlink(ServerDraftFile.path(home))
    }
  }

  public static let store = Store()
}
