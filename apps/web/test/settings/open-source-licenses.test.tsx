// gate-reads: THIRD_PARTY_NOTICES.md
// Settings -> About -> Open-source licenses: the shipped notices (THIRD_PARTY_NOTICES.md) read from the app itself, offline.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it } from 'vitest'
import { OpenSourceLicenses, parseNotices } from '../../src/features/settings/OpenSourceLicenses.tsx'

afterEach(cleanup)

const FILE = readFileSync(join(__dirname, '../../../../THIRD_PARTY_NOTICES.md'), 'utf8')

describe('parseNotices', () => {
  it('splits the file into its sections and counts its licence texts', () => {
    const p = parseNotices('# T\n\nintro\n\n## One\n\n### MIT A\ntext a\n### MIT B\ntext b\n\n## Two\n\nplain\n')
    expect(p.sections.map((s) => s.title)).toEqual(['Third-party notices', 'One', 'Two'])
    expect(p.licenseCount).toBe(2)
    expect(p.sections[1]?.body).toContain('text b')
  })
  it('keeps every line of the real file, upstream headers included', () => {
    const p = parseNotices(FILE)
    expect(p.sections.length).toBeGreaterThan(5)
    expect(p.sections.map((s) => s.body).join('')).toContain('Copyright (c) 2026 T3 Tools Inc.')
  })
})

describe('OpenSourceLicenses', () => {
  it('shows how many notices ship, and opens the full text from the bundle', async () => {
    render(<OpenSourceLicenses />)
    const button = await screen.findByRole('button', { name: /open-source licenses/i })
    await waitFor(() => expect(screen.getByText(/\d+ licence texts?/)).toBeTruthy())
    await userEvent.click(button)
    expect(await screen.findByText(/Third-party notices/)).toBeTruthy()
    expect(await screen.findAllByText(/MIT License/i)).not.toHaveLength(0)
  })
})

describe('Settings -> About', () => {
  it('has the licenses row', async () => {
    const { AboutSection } = await import('../../src/features/settings/SettingsScreen.tsx')
    render(<AboutSection />)
    expect(await screen.findByTestId('open-source-licenses')).toBeTruthy()
  })
})
