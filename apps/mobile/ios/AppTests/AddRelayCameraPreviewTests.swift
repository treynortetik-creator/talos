import AVFoundation
import TalosRelayCore
import UIKit
import XCTest

@testable import App

/// The scan sheet's camera box: the video layer is part of the visible box, fills it after layout whenever the session is attached
/// (even after layout has settled, as when the camera permission answer arrives late), and nothing opaque covers it.
/// A simulator has no camera, so this attaches the session directly; the real-device picture is not covered here.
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

    private func videoLayer(in box: UIView) -> AVCaptureVideoPreviewLayer? {
        if let own = box.layer as? AVCaptureVideoPreviewLayer { return own }
        return box.layer.sublayers?.compactMap { $0 as? AVCaptureVideoPreviewLayer }.first
    }

    func testThePreviewFillsTheCameraBoxAfterLayoutHasSettled() throws {
        let (vc, window) = try host()
        defer { window.isHidden = true }
        vc.view.layoutIfNeeded()
        let box = vc.cameraBox
        XCTAssertEqual(box.bounds.height, 320)
        XCTAssertGreaterThan(box.bounds.width, 0)

        vc.attachSession()
        vc.view.layoutIfNeeded()

        XCTAssertNotNil(vc.cameraBox.previewLayer.session, "the capture session is not attached to the preview")
        let video = try XCTUnwrap(videoLayer(in: box), "the video layer is not part of the camera box")
        XCTAssertEqual(video.bounds.size, box.bounds.size, "the video layer does not fill the box")
        XCTAssertGreaterThan(video.bounds.width, 0)
        XCTAssertEqual(video.bounds.height, 320)
        XCTAssertEqual(video.videoGravity, .resizeAspectFill)
        XCTAssertFalse(box.isHidden)
        XCTAssertEqual(box.alpha, 1)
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

    private final class CountingKeychain: KeychainBacking {
        private let inner = InMemoryKeychain()
        private(set) var writes = 0
        func read() throws -> Data? { try inner.read() }
        func write(_ data: Data) throws { writes += 1; try inner.write(data) }
        func delete() throws { try inner.delete() }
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

    func testConnectSavesOnceStaysModalAndSwitchesWithTheScannedCode() throws {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first, "no window scene")
        let window = UIWindow(windowScene: scene)
        defer { window.isHidden = true }
        let root = UIViewController()
        window.rootViewController = root
        window.makeKeyAndVisible()
        let keychain = CountingKeychain()
        let store = RelayStore(backing: keychain)
        let flow = AddRelayFlow(fetcher: OneServer(), attester: AddRelayFlowTests.StubAttestRunner(.verdict(.pass)), appVersion: "1.0")
        let vc = AddRelayViewController(flow: flow, runtime: RelayRuntime(
            store: { store }, dataStores: NoStores(), allowBuildTime: false, onSwitch: {}, clearKeys: { _ in }))
        vc.cameraStatus = { .denied }
        var switches: [URL?] = []
        var modalAtSwitch = false
        vc.switchRelay = { [weak vc] _, url in
            switches.append(url)
            modalAtSwitch = vc?.isModalInPresentation == true
        }
        root.present(vc, animated: false)
        let code = "01234567890123456789012345"
        vc.handle(link: "https://mine.example.com/enroll#\(code)&fp=\(String(repeating: "A", count: 43))")
        waitFor("the confirm screen") { self.button("addrelay.connect", in: vc.view) != nil }
        XCTAssertFalse(vc.isModalInPresentation, "nothing is saved before Connect")
        XCTAssertEqual(keychain.writes, 0)

        let connect = try XCTUnwrap(button("addrelay.connect", in: vc.view))
        connect.sendActions(for: .primaryActionTriggered)
        XCTAssertTrue(vc.isModalInPresentation)
        XCTAssertTrue(AddRelayViewController.isConnecting())
        XCTAssertFalse(connect.isEnabled)
        connect.sendActions(for: .primaryActionTriggered)

        waitFor("the switch") { !switches.isEmpty }
        XCTAssertEqual(switches, [URL(string: "https://mine.example.com/enroll#\(code)")])
        XCTAssertTrue(modalAtSwitch, "still modal when the switch runs")
        XCTAssertEqual(keychain.writes, 1, "a double press saves once")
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
