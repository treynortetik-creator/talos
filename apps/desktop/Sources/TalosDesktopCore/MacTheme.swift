import Foundation

/// The page's built-in themes, for the parts of one Settings this app draws inside it: this app's own copy of the palettes in
/// packages/protocol/themes, held against them by a test. The page only names a theme (`MacSettingsLook`); it never sends a colour, so a
/// server that was taken over cannot paint a button away.
public struct MacTheme: Equatable, Sendable {
  public var bg: UInt32
  public var surface: UInt32
  public var surface2: UInt32
  public var line: UInt32
  public var text: UInt32
  public var text2: UInt32
  public var accent: UInt32
  public var onAccent: UInt32
  public var accentText: UInt32
  public var ok: UInt32
  public var warn: UInt32
  public var danger: UInt32
  public var focus: UInt32

  public static func palette(_ name: MacSettingsLook.ThemeName, _ mode: MacSettingsLook.Mode) -> MacTheme {
    switch (name, mode) {
    case (.talos, .light):
      return MacTheme(
        bg: 0xF3E6CF, surface: 0xFBF4E6, surface2: 0xE8D6B6, line: 0xD3BF9C, text: 0x141110,
        text2: 0x5A4A3C, accent: 0xD9692B, onAccent: 0x141110, accentText: 0x9A3F12, ok: 0x2E6A3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x141110)
    case (.talos, .dark):
      return MacTheme(
        bg: 0x141110, surface: 0x1C1815, surface2: 0x272119, line: 0x3A3128, text: 0xF3E6CF,
        text2: 0xB8A68E, accent: 0xD9692B, onAccent: 0x141110, accentText: 0xD9692B, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xF3E6CF)
    case (.paper, .light):
      return MacTheme(
        bg: 0xF7F7F5, surface: 0xFFFFFF, surface2: 0xEBEBE6, line: 0xD4D4CC, text: 0x1B1B1B,
        text2: 0x52524C, accent: 0x3F5FD0, onAccent: 0xFFFFFF, accentText: 0x2D4BB8, ok: 0x1F6B3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x1B1B1B)
    case (.paper, .dark):
      return MacTheme(
        bg: 0x101216, surface: 0x181B21, surface2: 0x22262E, line: 0x343944, text: 0xECEEF2,
        text2: 0xA9AFBC, accent: 0x3F5FD0, onAccent: 0xFFFFFF, accentText: 0x8EA6FF, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xECEEF2)
    case (.hearth, .light):
      return MacTheme(
        bg: 0xEEF2E8, surface: 0xF8FAF4, surface2: 0xDFE6D3, line: 0xC2CDB0, text: 0x14201A,
        text2: 0x44523F, accent: 0x2F7A4D, onAccent: 0xFFFFFF, accentText: 0x1F6038, ok: 0x2E6A3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x14201A)
    case (.hearth, .dark):
      return MacTheme(
        bg: 0x0F1712, surface: 0x162019, surface2: 0x1F2B23, line: 0x33443A, text: 0xE6EFE4,
        text2: 0xA6B8A6, accent: 0x2F7A4D, onAccent: 0xFFFFFF, accentText: 0x7FCF9D, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xE6EFE4)
    case (.iris, .light):
      return MacTheme(
        bg: 0xF4EEFB, surface: 0xFFFFFF, surface2: 0xE8DFF4, line: 0xD6C9E8, text: 0x1F1730,
        text2: 0x594A72, accent: 0x7D3FC0, onAccent: 0xFFFFFF, accentText: 0x6B2FB0, ok: 0x1F6B3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x1F1730)
    case (.iris, .dark):
      return MacTheme(
        bg: 0x130D1C, surface: 0x1C1428, surface2: 0x281D38, line: 0x3D2E55, text: 0xF0EAF8,
        text2: 0xB3A5C9, accent: 0x7D3FC0, onAccent: 0xFFFFFF, accentText: 0xC39CF0, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xF0EAF8)
    case (.harbor, .light):
      return MacTheme(
        bg: 0xF2F6F6, surface: 0xFFFFFF, surface2: 0xE3ECEC, line: 0xC8D6D6, text: 0x12201F,
        text2: 0x4A5E5E, accent: 0x0F7480, onAccent: 0xFFFFFF, accentText: 0x0B626D, ok: 0x1F6B3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x12201F)
    case (.harbor, .dark):
      return MacTheme(
        bg: 0x0D1517, surface: 0x141E21, surface2: 0x1D2A2E, line: 0x2E4247, text: 0xE9F1F2,
        text2: 0xA2B4B8, accent: 0x0F7480, onAccent: 0xFFFFFF, accentText: 0x6FD0DA, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xE9F1F2)
    }
  }
}

extension MacSettingsLook.TextSize {
  /// `TEXT_SIZE_PERCENT` (apps/web/src/lib/theme.ts): one rem of the page is 16 px times this.
  public var scale: Double {
    switch self {
    case .standard: return 1
    case .large: return 1.15
    case .larger: return 1.3
    case .largest: return 1.5
    }
  }
}
