import Foundation

/// The check under the Agent folder box. It never creates or changes anything.
public enum AgentFolderCheck {
  public enum Result: Equatable, Sendable {
    case ok
    case okProtected(String)
    case empty
    case missing(String)
    case notAFolder(String)
    case notAccessible(String)

    public var isProblem: Bool {
      switch self {
      case .ok, .okProtected: return false
      default: return true
      }
    }

    public var text: String {
      switch self {
      case .ok: return "Folder found."
      case .okProtected(let f): return "Folder found. It is inside \(f), a folder macOS protects, so macOS asks Talos once."
      case .empty: return "Choose a folder, or leave the default."
      case .missing(let p): return "No folder at \(p) yet. Talos makes it when it sets up your agent; Adopt and Choose need one that exists."
      case .notAFolder(let p): return "\(p) is a file, not a folder."
      case .notAccessible(let p): return "Talos can't open \(p). Check its permissions."
      }
    }
  }

  public static func check(_ path: String, home: String) -> Result {
    let trimmed = path.trimmingCharacters(in: .whitespaces)
    if trimmed.isEmpty { return .empty }
    let full = PathUtil.expandTilde(trimmed, home: home)
    var isDirectory: ObjCBool = false
    if !FileManager.default.fileExists(atPath: full, isDirectory: &isDirectory) { return .missing(full) }
    if !isDirectory.boolValue { return .notAFolder(full) }
    if !FileManager.default.isReadableFile(atPath: full) || !FileManager.default.isExecutableFile(atPath: full) { return .notAccessible(full) }
    if let f = FirstRun.protectedFolder(trimmed, home: home) { return .okProtected(f) }
    return .ok
  }
}
