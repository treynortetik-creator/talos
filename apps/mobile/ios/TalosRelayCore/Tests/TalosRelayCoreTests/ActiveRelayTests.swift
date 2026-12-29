import XCTest
@testable import TalosRelayCore

private struct DamagedKeychain: KeychainBacking {
    func read() throws -> Data? { Data("not json".utf8) }
    func write(_ data: Data) throws {}
    func delete() throws {}
}

final class ActiveRelayTests: XCTestCase {
    private let buildTime = URL(string: "https://build.example.com")!

    func testNoProfileFallsBackToTheBuildTimeURLOnlyWhenAllowed() {
        let s = RelayStore(backing: InMemoryKeychain())
        let a = ActiveRelay.resolve(store: s, buildTimeURL: buildTime, allowBuildTime: true)
        XCTAssertEqual(a?.origin, buildTime)
        XCTAssertNil(a?.profile)
        XCTAssertNil(a?.dataStoreId, "the build-time fallback uses the default data store")
        XCTAssertNil(ActiveRelay.resolve(store: s, buildTimeURL: buildTime, allowBuildTime: false))
        XCTAssertNil(ActiveRelay.resolve(store: s, buildTimeURL: nil, allowBuildTime: true))
        // no store at all reads as no profile
        XCTAssertEqual(ActiveRelay.resolve(store: nil, buildTimeURL: buildTime, allowBuildTime: true)?.origin, buildTime)
        XCTAssertNil(ActiveRelay.resolve(store: nil, buildTimeURL: buildTime, allowBuildTime: false))
    }

    func testADamagedStoreNeverFallsBack() {
        let s = RelayStore(backing: DamagedKeychain())
        XCTAssertNil(ActiveRelay.resolve(store: s, buildTimeURL: buildTime, allowBuildTime: true))
    }
}
