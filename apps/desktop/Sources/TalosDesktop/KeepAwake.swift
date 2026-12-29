import AppKit
import Foundation
import IOKit.ps
import IOKit.pwr_mgt
import TalosDesktopCore

/// Only idle sleep is prevented. The screen can turn off and a closed lid can still put the Mac to sleep.
protocol PowerSource {
  var onAC: Bool { get }
  var batteryPercent: Int? { get }
}

extension PowerSource {
  var batteryPercent: Int? { nil }
}

protocol SleepAssertions {
  /// An assertion id, or nil when macOS refused.
  func take(reason: String) -> UInt32?
  func release(_ id: UInt32)
}

@MainActor
final class KeepAwake: ObservableObject {
  enum Status: Equatable {
    case off
    /// On, holding the assertion now.
    case holding
    case waitingForPower
    case failed
  }

  static let shared = KeepAwake(power: SystemPower(), assertions: SystemAssertions())
  enum Work: Hashable { case sessions, update, serverMove(UUID) }
  private var active = Set<Work>()
  private var grace: Task<Void, Never>?
  private var mode = DesktopConfig.AwakeMode.never

  @Published private(set) var status: Status = .off
  private var held: UInt32?
  private let power: PowerSource
  private let assertions: SleepAssertions
  private var started = false
  private var terminateObserver: NSObjectProtocol?
  private var powerLoopSource: CFRunLoopSource?

  init(power: PowerSource, assertions: SleepAssertions) {
    self.power = power
    self.assertions = assertions
  }

  /// How many assertions Talos holds right now: 0 or 1, never more.
  var holdsAssertion: Bool { held != nil }

  /// Called once at launch with the saved setting: also starts listening for power changes and for quit.
  func start(mode: DesktopConfig.AwakeMode) {
    self.mode = mode
    if !started {
      started = true
      terminateObserver = NotificationCenter.default.addObserver(
        forName: NSApplication.willTerminateNotification, object: nil, queue: .main
      ) { [weak self] _ in
        MainActor.assumeIsolated { self?.shutdown() }
      }
      powerLoopSource = SystemPower.watch { [weak self] in Task { @MainActor in self?.powerChanged() } }
    }
    reconcile()
  }

  func setEnabled(_ on: Bool) { setMode(on ? .pluggedIn : .never) }

  func setMode(_ mode: DesktopConfig.AwakeMode) {
    self.mode = mode
    reconcile()
  }

  /// Only the last finish starts the countdown. Another start during it keeps the same assertion.
  func work(_ kind: Work, running: Bool) {
    if running {
      guard active.insert(kind).inserted else { return }
      grace?.cancel()
      grace = nil
    } else {
      guard active.remove(kind) != nil, active.isEmpty else { return }
      grace = Task { [weak self] in
        do { try await Task.sleep(for: .seconds(3_600)) } catch { return }
        guard !Task.isCancelled else { return }
        self?.grace = nil
        if self?.mode == .working { self?.reconcile() }
      }
    }
    if mode == .working { reconcile() }
  }

  /// The power source changed (plugged in, unplugged).
  func powerChanged() { reconcile() }

  /// Quit: let go for good.
  func shutdown() {
    grace?.cancel()
    grace = nil
    mode = .never
    reconcile()
    if let s = powerLoopSource {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), s, .defaultMode)
      powerLoopSource = nil
    }
  }

  private func reconcile() {
    let wanted = mode == .pluggedIn || (mode == .working && (!active.isEmpty || grace != nil))
    if wanted && (power.onAC || (mode == .working && (power.batteryPercent ?? 0) >= 20)) {
      if held == nil { held = assertions.take(reason: "Keep my Mac awake for my agent") }
      status = held == nil ? .failed : .holding
    } else {
      if let id = held {
        assertions.release(id)
        held = nil
      }
      status = wanted ? .waitingForPower : .off
    }
  }

  static func stateNote(_ s: Status) -> String? {
    switch s {
    case .off, .holding: return nil
    case .waitingForPower: return "Plug in your Mac to keep it awake now."
    case .failed: return "Your Mac couldn’t stay awake this time."
    }
  }
}

struct SystemPower: PowerSource {
  /// Whether this Mac has a battery of its own (a UPS is not one). Can't tell: true, the laptop's words.
  static var hasBattery: Bool {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
      let list = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef]
    else { return true }
    return list.contains {
      (IOPSGetPowerSourceDescription(info, $0)?.takeUnretainedValue() as? [String: Any])?[kIOPSTypeKey] as? String == kIOPSInternalBatteryType
    }
  }

  var onAC: Bool {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
      let type = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() as String?
    else { return false }  // can't tell: don't hold the Mac awake
    return type == kIOPSACPowerValue
  }

  var batteryPercent: Int? {
    guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
      let type = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() as String?, type == kIOPSBatteryPowerValue,
      let list = IOPSCopyPowerSourcesList(info)?.takeRetainedValue() as? [CFTypeRef]
    else { return nil }
    for source in list {
      guard let battery = IOPSGetPowerSourceDescription(info, source)?.takeUnretainedValue() as? [String: Any],
        battery[kIOPSTypeKey] as? String == kIOPSInternalBatteryType,
        let current = battery[kIOPSCurrentCapacityKey] as? Int,
        let full = battery[kIOPSMaxCapacityKey] as? Int, full > 0, (0...full).contains(current)
      else { continue }
      return current * 100 / full
    }
    return nil
  }

  /// Calls `changed` on the main run loop whenever the power source changes.
  static func watch(_ changed: @escaping @Sendable () -> Void) -> CFRunLoopSource? {
    final class Box { let f: @Sendable () -> Void; init(_ f: @escaping @Sendable () -> Void) { self.f = f } }
    let box = Unmanaged.passRetained(Box(changed))
    guard
      let src = IOPSNotificationCreateRunLoopSource(
        { ctx in
          guard let ctx else { return }
          Unmanaged<Box>.fromOpaque(ctx).takeUnretainedValue().f()
        }, box.toOpaque())?.takeRetainedValue()
    else {
      box.release()
      return nil
    }
    CFRunLoopAddSource(CFRunLoopGetMain(), src, .defaultMode)
    return src
  }
}

struct SystemAssertions: SleepAssertions {
  func take(reason: String) -> UInt32? {
    var id: IOPMAssertionID = 0
    let r = IOPMAssertionCreateWithName(
      kIOPMAssertionTypePreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn), reason as CFString, &id)
    return r == kIOReturnSuccess ? id : nil
  }
  func release(_ id: UInt32) { IOPMAssertionRelease(id) }
}
