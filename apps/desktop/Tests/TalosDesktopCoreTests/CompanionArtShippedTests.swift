import Foundation
import Testing

@testable import TalosDesktopCore

/// The art folder and the app must agree, or the Mac app silently ignores new art: an unknown sheet or clip is skipped quietly by the
/// decoder, and a picture that build-app.sh does not copy is simply not in the bundle. These read the real folders and the real
/// script, so a new sheet, clip or file that only one side knows about fails here.
@Suite("Companion art shipped")
struct CompanionArtShippedTests {
  static let root = URL(fileURLWithPath: companionResourcesDir, isDirectory: true)
  static let script = URL(fileURLWithPath: #filePath).appendingPathComponent("../../../scripts/build-app.sh").standardized
  /// Every folder under the art root that has a companion.json, as "" for the root itself and "name/" for the others, so a season
  /// folder added later is checked without anyone editing this list.
  static let folders: [String] = {
    var out: [String] = []
    let fm = FileManager.default
    if fm.fileExists(atPath: root.path + "/companion.json") { out.append("") }
    let names = ((try? fm.contentsOfDirectory(atPath: root.path)) ?? []).sorted()
    for n in names {
      var isDir: ObjCBool = false
      if fm.fileExists(atPath: root.path + "/" + n, isDirectory: &isDir), isDir.boolValue,
        fm.fileExists(atPath: root.path + "/" + n + "/companion.json")
      {
        out.append(n + "/")
      }
    }
    return out
  }()

  @Test func everyArtFolderIsFoundNotListed() {
    #expect(Self.folders.contains("") && Self.folders.contains("christmas/"), "\(Self.folders)")
  }

  /// The files build-app.sh copies, computed by running its own COMPANION_FILES lines (from the assignment to the check loop that follows) in bash.
  static func copyList(scriptText: String? = nil) throws -> [String] {
    let text = try scriptText ?? String(contentsOf: script, encoding: .utf8)
    var lines: [Substring] = []
    var inside = false
    for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
      if line.hasPrefix("COMPANION_FILES=") { inside = true }
      if line.hasPrefix("for f in $COMPANION_FILES") { break }
      if inside { lines.append(line) }
    }
    try #require(!lines.isEmpty && inside, "the COMPANION_FILES block in build-app.sh was not found")
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/bash")
    p.arguments = ["-c", lines.joined(separator: "\n") + "\nprintf '%s\\n' $COMPANION_FILES"]
    let out = Pipe()
    p.standardOutput = out
    try p.run()
    let data = out.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    #expect(p.terminationStatus == 0)
    return String(decoding: data, as: UTF8.self).split(separator: "\n").map(String.init)
  }

  static func pngs(in folder: String) throws -> [String] {
    try FileManager.default.contentsOfDirectory(atPath: root.path + "/" + folder).filter { $0.hasSuffix(".png") }.map { folder + $0 }
  }

  static func manifest(_ folder: String) throws -> [String: Any] {
    let data = try #require(FileManager.default.contents(atPath: root.path + "/" + folder + "companion.json"))
    return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
  }

  @Test func everyPictureInTheArtFoldersIsCopiedIntoTheApp() throws {
    let list = Set(try Self.copyList())
    for folder in Self.folders {
      for png in try Self.pngs(in: folder) { #expect(list.contains(png), "\(png) is in Resources/companion but build-app.sh does not copy it") }
    }
  }

  @Test func everyFileTheScriptCopiesExists() throws {
    let list = try Self.copyList()
    #expect(list.contains("companion.json") && list.contains("christmas/companion.json"))
    for f in list {
      let size = (try? FileManager.default.attributesOfItem(atPath: Self.root.path + "/" + f)[.size] as? Int) ?? 0
      #expect((size ?? 0) > 0, "\(f) is in build-app.sh's list but missing or empty")
    }
  }

  @Test func everyClipTheManifestsNameIsOneTheAppKnows() throws {
    for folder in Self.folders {
      let clips = try #require(try Self.manifest(folder)["clips"] as? [String: Any])
      #expect(!clips.isEmpty)
      for name in clips.keys {
        #expect(CompanionAtlas.knownClips.contains(name), "\(folder)companion.json names the clip \(name), which the app does not know (it would be skipped quietly)")
      }
      let a = try CompanionAtlas.decode(try #require(FileManager.default.contents(atPath: Self.root.path + "/" + folder + "companion.json"))).get()
      #expect(a.rejected.isEmpty, "rejected clips in \(folder)companion.json: \(a.rejected)")
      #expect(Set(a.clips.keys) == Set(clips.keys), "a clip of \(folder)companion.json was dropped on decode")
    }
  }

  @Test func everySheetTheManifestsNameMapsToASheetCaseAndHasItsFiles() throws {
    for folder in Self.folders {
      let m = try Self.manifest(folder)
      let atlases = try #require(m["atlases"] as? [String: Any])
      for (name, value) in atlases {
        let sheet = try #require(CompanionAtlas.Sheet(rawValue: name), "\(folder)companion.json names the sheet \(name), which has no Sheet case")
        let grid = try #require((value as? [String: Any])?["grid"] as? [Int])
        let a = try CompanionAtlas.decode(try #require(FileManager.default.contents(atPath: Self.root.path + "/" + folder + "companion.json"))).get()
        #expect(a.grid(sheet) == .init(columns: grid[0], rows: grid[1]), "\(name): the app reads the manifest's own grid")
        for scale in [1, 2] {
          #expect(FileManager.default.fileExists(atPath: Self.root.path + "/" + folder + sheet.fileName(scale: scale)), "\(folder)\(sheet.fileName(scale: scale))")
        }
      }
      for (cname, value) in try #require(m["clips"] as? [String: Any]) {
        let atlas = try #require((value as? [String: Any])?["atlas"] as? String)
        #expect(atlases[atlas] != nil, "\(cname) plays on \(atlas), which the manifest's atlases block does not state")
      }
    }
  }

  @Test func theTreeSheetIsChristmasOnly() throws {
    #expect((try Self.manifest("")["atlases"] as? [String: Any])?["talos-tree"] == nil)
    #expect((try Self.manifest("christmas/")["atlases"] as? [String: Any])?["talos-tree"] != nil)
    #expect(try Self.pngs(in: "").allSatisfy { !$0.hasPrefix("talos-tree") })
  }
}
