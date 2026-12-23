// gate-reads: apps/mobile/ios/App/App/Relay/FirstRunView.swift apps/mobile/ios/App/App/Relay/AddRelayViewController.swift apps/desktop/Sources/TalosDesktopCore/MacWords.swift apps/desktop/Sources/TalosDesktopCore/OnboardingCopy.swift apps/desktop/Sources/TalosDesktop/SettingsPhoneTab.swift apps/desktop/Sources/TalosDesktopCore/StatusMenuModel.swift apps/desktop/Sources/TalosDesktop/StatusMenu.swift
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { withoutComments } from './swift-source.ts'

const read = (path: string) => withoutComments(readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8'))

describe('the iPhone app tells a new owner where the setup code is', () => {
  // the words the Mac app itself shows, the button's without its trailing dots
  const words = read('apps/desktop/Sources/TalosDesktopCore/MacWords.swift')
  const word = (name: string) => words.match(new RegExp(`static let ${name} = "([^"\\\\]+)(?:\\\\u\\{2026\\})?"`))?.[1]
  const [macWindow, tabPhone, button] = [word('macWindow'), word('tabPhone'), word('connectAPhone')]

  it('the button is in the Phone & Mac tab of the Mac window, and opens the phone code', () => {
    expect([macWindow, tabPhone, button]).toEqual(['Mac Permissions & Startup', 'Phone & Mac', 'Connect a phone'])
    const tab = read('apps/desktop/Sources/TalosDesktop/SettingsPhoneTab.swift')
    expect(tab).toContain('SettingsPage(title: MacWords.tabPhone)')
    expect(tab).toContain('let phone = StatusMenuModel.connectPhoneTitle(')
    expect(tab).toContain('Button(phone) { SignInAction.startPhone(model: model) }')
    expect(read('apps/desktop/Sources/TalosDesktopCore/StatusMenuModel.swift')).toContain(
      'setupDone ? MacWords.connectAPhone : nil',
    )
    expect(read('apps/desktop/Sources/TalosDesktop/StatusMenu.swift')).toContain('Button(MacWords.macWindowItem)')
  })

  it("the Mac's steps for scanning in the app name the button the app shows", () => {
    const button = 'Add this Talos server'
    expect(read('apps/mobile/ios/App/App/Relay/AddRelayViewController.swift')).toContain(`button("${button}"`)
    expect(read('apps/desktop/Sources/TalosDesktopCore/OnboardingCopy.swift')).toContain(`tap ${button}.`)
  })

  for (const file of ['FirstRunView.swift', 'AddRelayViewController.swift'])
    it(`${file} names the way to the Mac app's button, not a command`, () => {
      const src = read(`apps/mobile/ios/App/App/Relay/${file}`)
      expect(src).toContain(`click Talos in the menu bar, choose ${macWindow}, then ${tabPhone}, and press ${button}.`)
      expect(src).not.toMatch(/Terminal|talos-app enroll/)
    })
})
