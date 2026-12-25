import XCTest
@testable import TalosRelayCore

private struct Vector: Decodable {
    let name: String
    let link: String
    let ok: Bool
    let code: String?
    let fp: String?
    let error: String?
    let origin: String?
    let macName: String?
}

private struct VectorFile: Decodable { let links: [Vector] }

/// Runs every enroll-link vector through the parser (the parser only: the app's no-fp refusal is tested separately). The vectors are
/// packages/protocol/fixtures/enroll-link/vectors.json, shared with the TS parser (found from this file's path).
final class EnrollLinkTests: XCTestCase {
    private func load() throws -> [Vector] {
        var dir = URL(fileURLWithPath: #filePath)
        for _ in 0..<7 { dir.deleteLastPathComponent() }  // the repo root: Tests/<target>/<file> inside apps/mobile/ios/<pkg>
        let url = dir.appending(path: "packages/protocol/fixtures/enroll-link/vectors.json")
        return try JSONDecoder().decode(VectorFile.self, from: Data(contentsOf: url)).links
    }

    func testEveryVector() throws {
        let cases = try load()
        XCTAssertFalse(cases.isEmpty)
        for v in cases {
            switch EnrollLink.parse(v.link) {
            case let .success(l):
                XCTAssertTrue(v.ok, "\(v.name): parsed but should fail with \(v.error ?? "?")")
                XCTAssertEqual(l.code, v.code, v.name)
                XCTAssertEqual(l.fp, v.fp, v.name)
                XCTAssertEqual(l.name, v.macName, v.name)
                if let want = v.origin { XCTAssertEqual(l.origin.absoluteString, want, v.name) }
                XCTAssertEqual(l.origin.path, "", v.name)
            case let .failure(e):
                XCTAssertFalse(v.ok, "\(v.name): failed with \(e.rawValue) but should parse")
                XCTAssertEqual(e.rawValue, v.error, v.name)
            }
        }
    }

    func testOriginKeepsPortOnly() throws {
        let l = try EnrollLink.parse("https://relay.example.com:8443/enroll#0123456789abcdefghjkmnpqrs").get()
        XCTAssertEqual(l.origin.absoluteString, "https://relay.example.com:8443")
    }

    func testAppRefusesLinkWithoutPin() throws {
        let bare = try EnrollLink.parse("https://relay.example.com/enroll#0123456789abcdefghjkmnpqrs").get()
        XCTAssertEqual(bare.requirePin(), .failure(.noFp))
        let fp = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_"
        let pinned = try EnrollLink.parse("https://relay.example.com/enroll#0123456789abcdefghjkmnpqrs&fp=\(fp)").get()
        XCTAssertEqual(pinned.requirePin(), .success(fp))
    }
}
