import XCTest
@testable import TalosRelayCore

private let idA = "r_abcdefghijklmnopqrst"
private let idB = "r_234567abcdefghijklmn"

private func profile(_ id: String, label: String = "Home", origin: String = "https://relay.example.com", fp: String = "A") -> RelayProfile {
    RelayProfile(
        id: id, origin: URL(string: origin)!, kind: .self, label: label,
        bridgeFp: String(repeating: fp, count: 43), deviceId: "d_abc", dataStoreId: UUID(),
        pushHandle: "h_1", stepUpKeyRef: nil, addedAt: Date(timeIntervalSince1970: 1_700_000_000))!
}

final class RelayIDTests: XCTestCase {

    func testProfileDecodeRefusesBadId() throws {
        let enc = JSONEncoder()
        enc.dateEncodingStrategy = .iso8601
        let json = try String(data: enc.encode(profile(idA)), encoding: .utf8)!
        let dec = JSONDecoder()
        dec.dateDecodingStrategy = .iso8601
        XCTAssertNoThrow(try dec.decode(RelayProfile.self, from: Data(json.utf8)))
        let broken = json.replacingOccurrences(of: idA, with: "bogus")
        XCTAssertThrowsError(try dec.decode(RelayProfile.self, from: Data(broken.utf8)))
    }
}

final class RelayStoreTests: XCTestCase {

    /// Another pairing is never erased by a scan that only claims its id.
    func testWithSeveralMacsAScanKeepsTheOthersAndOnlyAClaimedIdIsRefused() throws {
        let kc = InMemoryKeychain()
        let s = RelayStore(backing: kc, keepsOthers: true)
        let a = profile(idA, label: "One", origin: "https://a.example.com")
        let b = profile(idB, label: "Two", origin: "https://b.example.com", fp: "B")
        try s.add(a)
        try s.add(b)
        XCTAssertEqual(try s.list().map(\.label), ["One", "Two"])
        let before = try kc.read()
        XCTAssertThrowsError(try s.add(profile(idA, origin: "https://b.example.com", fp: "C")))
        XCTAssertEqual(try kc.read(), before, "nothing is written")
        try s.add(profile(idA, label: "One again", origin: "https://a.example.com"))
        XCTAssertEqual(try s.list().map(\.label), ["Two", "One again"])
        try s.remove(id: idA)
        XCTAssertEqual(try s.list().map(\.label), ["Two"])
        XCTAssertEqual(try s.list().first?.name, "Mac 2", "a stored name is not renumbered when another Mac goes")
        XCTAssertNil(try s.active(), "removing the open one chooses no other")
    }

    func testRemoveClearsActive() throws {
        let kc = InMemoryKeychain()
        let s = RelayStore(backing: kc)
        try s.add(profile(idA))
        try s.remove(id: idB)
        XCTAssertEqual(try s.list().count, 1)
        try s.remove(id: idA)
        XCTAssertEqual(try s.list(), [])
        XCTAssertNil(try s.activeId())
        XCTAssertNil(try kc.read())
    }
}

final class RelayDescriptorTests: XCTestCase {
    private func decode(minApp: String = "0.0.0", id: String = idA) throws -> RelayDescriptor {
        let j = #"{"protocol":1,"relay_version":"1.2.3","relay_id":"\#(id)","kind":"self","min_app":"\#(minApp)"}"#
        return try JSONDecoder().decode(RelayDescriptor.self, from: Data(j.utf8))
    }

    func testRefusesBadRelayId() {
        XCTAssertThrowsError(try decode(id: "r_short"))
    }
}
