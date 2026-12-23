// jsdom has no matchMedia, so a card draws as on a computer. This answers the app's own phone query; restore it after each test.
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'

const real = window.matchMedia

export function phoneWidth(phone: boolean): void {
  window.matchMedia = ((q: string) => ({
    matches: phone && q === PHONE_QUERY,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia
}

export function restoreWidth(): void {
  window.matchMedia = real
}
