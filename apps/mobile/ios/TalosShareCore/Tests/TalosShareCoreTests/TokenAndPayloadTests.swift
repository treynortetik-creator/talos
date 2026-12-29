import Foundation
import Testing

@testable import TalosShareCore

@Suite("ShareToken")
struct ShareTokenTests {

    @Test func neverPrintsTheSecret() {
        let t = token([.text, .files])
        var dumped = ""
        dump(t, to: &dumped)
        for s in ["\(t)", String(describing: t), String(reflecting: t), dumped, "\(String(describing: Optional(t)))"] {
            #expect(!s.contains("talos_share_"))
            #expect(!s.contains(String(repeating: "A", count: 10)))
        }
    }
}

@Suite("SharePayload limits")
struct SharePayloadTests {

    @Test func lengthIsUTF16LikeTheRelay() {
        let note = String(repeating: "😀", count: 2_001)
        #expect(note.count == 2_001)
        #expect(throws: ShareRefusal.fieldTooLong(.note)) { try SharePayload(text: "x", note: note).validate(scopes: [.text]) }
        #expect(throws: Never.self) {
            try SharePayload(text: "x", note: String(repeating: "😀", count: 2_000)).validate(scopes: [.text])
        }
    }

    @Test func titleIsCutOnAWholeCharacter() {
        let t = ShareLimits.cutTitle("😀" + String(repeating: "a", count: 400))
        #expect(t.utf16.count == 300)
        #expect(throws: Never.self) { try SharePayload(text: "x", title: t).validate(scopes: [.text]) }
    }

    @Test func aFileFromFilesIsAFileAndNotesTextStaysText() {
        #expect(ShareKind.isFile(["public.plain-text", "public.file-url"]) && ShareKind.fileType(["public.file-url", "public.plain-text"]) == .plainText)
        #expect(!ShareKind.isFile(["public.plain-text"]))
    }

    @Test func fileCountAndSizeBoundaries() throws {
        let d = try scratch(); defer { try? FileManager.default.removeItem(at: d) }
        let small = ShareFile(url: try makeFile(d, name: "s", bytes: 1), filename: "s", mimeType: "image/png")
        #expect(throws: Never.self) { try SharePayload(files: Array(repeating: small, count: 4)).validate(scopes: [.text, .files]) }
        #expect(throws: ShareRefusal.tooManyFiles) {
            try SharePayload(files: Array(repeating: small, count: 5)).validate(scopes: [.text, .files])
        }
        let max = ShareFile(url: try makeFile(d, name: "max", bytes: 20 * 1024 * 1024), filename: "max", mimeType: "video/mp4")
        let over = ShareFile(url: try makeFile(d, name: "over", bytes: 20 * 1024 * 1024 + 1), filename: "over", mimeType: "video/mp4")
        #expect(throws: Never.self) { try SharePayload(files: [max]).validate(scopes: [.text, .files]) }
        #expect(throws: ShareRefusal.fileTooLarge) { try SharePayload(files: [over]).validate(scopes: [.text, .files]) }
        let missing = ShareFile(url: d.appendingPathComponent("nope"), filename: "nope", mimeType: "image/png")
        #expect(throws: ShareRefusal.fileUnreadable) { try SharePayload(files: [missing]).validate(scopes: [.text, .files]) }
    }
}
