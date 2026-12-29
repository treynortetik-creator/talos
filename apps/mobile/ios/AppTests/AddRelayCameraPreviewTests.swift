import AVFoundation
import TalosRelayCore
import UIKit
import XCTest

@testable import App

@MainActor
final class AddRelayCameraPreviewTests: XCTestCase {
    private struct NoFetch: DescriptorFetching {
        func fetch(origin: URL) async throws -> RelayDescriptor { throw DescriptorFetchError.network }
    }

    private struct NoStores: RelayDataStoreAccess {
        func identifiers() async -> [UUID] { [] }
        func remove(_ id: UUID) async -> Bool { true }
        func clearDefault() async {}
    }

    private func host(status: AVAuthorizationStatus = .authorized) throws -> (AddRelayViewController, UIWindow) {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first, "no window scene")
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        let flow = AddRelayFlow(fetcher: NoFetch(), attester: AddRelayFlowTests.StubAttestRunner(.verdict(.pass)), appVersion: "1.0")
        let vc = AddRelayViewController(flow: flow, runtime: RelayRuntime(store: { nil }, dataStores: NoStores(), allowBuildTime: false))
        vc.cameraStatus = { status }
        vc.requestCameraAccess = { $0(status == .authorized) }
        window.rootViewController = vc
        window.makeKeyAndVisible()
        return (vc, window)
    }

    func testADeniedCameraShowsTheDeniedScreenAndNoCameraBox() throws {
        let (vc, window) = try host(status: .denied)
        defer { window.isHidden = true }
        vc.view.layoutIfNeeded()
        XCTAssertNil(vc.cameraBox.superview, "the camera box is gone from the denied screen")
        XCTAssertNil(vc.cameraBox.previewLayer.session)
    }

    private struct OneServer: DescriptorFetching {
        func fetch(origin: URL) async throws -> RelayDescriptor {
            let json = #"{"protocol":1,"relay_version":"1.0.0","relay_id":"r_abcdefghijklmnopqrst","kind":"self","min_app":"0.0.0"}"#
            return try JSONDecoder().decode(RelayDescriptor.self, from: Data(json.utf8))
        }
    }

    private func waitFor(_ what: String, _ cond: () -> Bool) {
        let until = Date(timeIntervalSinceNow: 5)
        while !cond(), Date() < until { RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.02)) }
        XCTAssertTrue(cond(), "timed out: \(what)")
    }

    private func button(_ id: String, in view: UIView) -> UIButton? {
        if let b = view as? UIButton, b.accessibilityIdentifier == id { return b }
        return view.subviews.lazy.compactMap { self.button(id, in: $0) }.first
    }

    private func label(_ id: String, in view: UIView) -> UILabel? {
        if let l = view as? UILabel, l.accessibilityIdentifier == id { return l }
        return view.subviews.lazy.compactMap { self.label(id, in: $0) }.first
    }

    func testTheLostMessagesWarningIsLeftOutOnlyForAPairingThatWasNeverFinished() throws {
        let store = RelayStore(backing: InMemoryKeychain())
        let link = "https://mine.example.com/enroll#01234567890123456789012345&fp=\(String(repeating: "A", count: 43))"
        func scan(unfinished: String?) throws -> AddRelayViewController {
            let flow = AddRelayFlow(fetcher: OneServer(), attester: AddRelayFlowTests.StubAttestRunner(.verdict(.pass)), appVersion: "1.0")
            let vc = AddRelayViewController(flow: flow, runtime: RelayRuntime(
                store: { store }, dataStores: NoStores(), allowBuildTime: false, onSwitch: {}, clearKeys: { _ in }))
            vc.cameraStatus = { .denied }
            vc.unfinishedKeyId = { unfinished }
            vc.loadViewIfNeeded()
            vc.handle(link: link)
            waitFor("the confirm screen") { self.button("addrelay.connect", in: vc.view) != nil }
            return vc
        }
        let first = try scan(unfinished: nil)
        XCTAssertNil(label("addrelay.replaces", in: first.view))
        try XCTUnwrap(button("addrelay.connect", in: first.view)).sendActions(for: .primaryActionTriggered)
        let saved = try XCTUnwrap(try store.active()).keyId
        XCTAssertNotNil(label("addrelay.replaces", in: try scan(unfinished: nil).view))
        XCTAssertNotNil(label("addrelay.replaces", in: try scan(unfinished: "another").view))
        XCTAssertNil(label("addrelay.replaces", in: try scan(unfinished: saved).view))
    }
}
