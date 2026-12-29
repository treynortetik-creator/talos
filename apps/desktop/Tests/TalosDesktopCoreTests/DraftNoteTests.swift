import Foundation
import Testing

@testable import TalosDesktopCore

/// The saved copy of Main's unsent text: what is read back, from whom, for which version, and for how long.
@Suite("Draft note")
struct DraftNoteTests {
  let mem = MemoryDraftDigest()

  func tmp() -> String {
    let d = NSTemporaryDirectory() + "talos-draft-note-\(UUID().uuidString.prefix(8))"
    try? FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true)
    return d + "/main-draft.json"
  }

  @Test func aGarbageFileOrASymlinkIsDroppedNotRead() throws {
    let p = tmp()
    try Data("not json".utf8).write(to: URL(fileURLWithPath: p))
    #expect(DraftNote.read(path: p, forVersion: "1.5.0", digests: mem) == nil && !FileManager.default.fileExists(atPath: p))
    let target = tmp()
    #expect(DraftNote.write(DraftNote(version: "1.5.0", text: "hello", partial: false, saved_at: Date().timeIntervalSince1970), to: target, digests: mem))
    try FileManager.default.createSymbolicLink(atPath: p, withDestinationPath: target)
    #expect(DraftNote.read(path: p, forVersion: "1.5.0", digests: mem) == nil, "a link is not the file this app wrote")
  }

  @Test func aPastePlaceholderOrATopBoxIsPartial() {
    #expect(DraftNote.looksPartial(text: "see [Pasted text #2 +10 lines]", boxStartsAtTop: false))
    #expect(DraftNote.looksPartial(text: "plain", boxStartsAtTop: true))
    #expect(!DraftNote.looksPartial(text: "plain", boxStartsAtTop: false))
  }

  @Test func aFileWithNoMatchingDigestIsNeverReadAndAMatchingOneIs() {
    let p = tmp()
    let n = DraftNote(version: "1.5.0", text: "hello", partial: false, saved_at: Date().timeIntervalSince1970)
    let mem = MemoryDraftDigest()
    #expect(DraftNote.write(n, to: p, digests: mem))
    #expect(DraftNote.read(path: p, forVersion: "1.5.0", digests: mem)?.text == "hello", "a match shows")
    #expect(DraftNote.read(path: p, forVersion: "1.5.0", digests: MemoryDraftDigest()) == nil, "no digest: nothing")
    let other = MemoryDraftDigest()
    _ = other.save("0000")
    #expect(DraftNote.read(path: p, forVersion: "1.5.0", digests: other) == nil, "another digest: nothing")
    DraftNote.remove(path: p, digests: mem)
    #expect(!FileManager.default.fileExists(atPath: p) && mem.read() == nil)
  }

  @Test func theDigestBindsVersionTimeAndText() {
    let a = DraftNote(version: "1.5.0", text: "hello", partial: false, saved_at: 100)
    var b = a; b.version = "1.5.1"
    var c = a; c.saved_at = 101
    var d = a; d.text = "hellp"
    #expect(Set([a.digest, b.digest, c.digest, d.digest]).count == 4)
    #expect(a.digest.count == 64)
  }
}
