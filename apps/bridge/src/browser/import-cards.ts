// The card that offers to import the owner's Chrome logins into the browser panel. The agent's `browser_import_logins` tool makes
// it: a question card whose buttons are the owner's Chrome profiles (read from Chrome's Local State) and "Not now". His signed tap
// on a profile is the approval: the bridge then reads that profile's cookies, takes the keychain password (macOS asks him once),
// sets the cookies on the panel's browser and writes the counts on the card. The agent is not asked to do any of it and is told
// nothing but that the card is waiting.
import {
  clipUnits,
  composeDialogCard,
  DIALOG_LABEL_MAX,
  DIALOG_MAX_OPTIONS,
  IMPORT_DIALOG_PREFIX,
  isChromeImportDialog,
  newId,
  newUlid,
  type WorkerDialogT,
} from '@talos-app/protocol'
import type { LedgerRow } from '../cards-ledger.ts'
import type { BridgeContext } from '../context.ts'
import { threadRef } from '../context.ts'
import { cardCreateFrame, cardUpdateFrame } from '../frames-out.ts'
import { runCommandAsync } from '../run-command.ts'
import { assertFrameFits } from '../transport.ts'
import {
  type ChromeProfile,
  chromeProfiles,
  chromeUserDir,
  type ImportDeps,
  importChromeLogins,
  importReport,
} from './chrome-import.ts'

const QUESTION = 'Import your Chrome logins into the Talos browser? Pick the Chrome profile to copy them from.'
const NOT_NOW = 'Not now'

/** What a test (or a Mac with Chrome somewhere else) can replace. */
export type ChromeImportSeams = {
  chromeDir?: string
  keychainPassword?: () => Promise<string>
}

/** The login keychain's "Chrome Safe Storage" password: macOS shows the owner one Allow prompt. Never logged. */
export async function keychainChromePassword(): Promise<string> {
  const r = await runCommandAsync(
    ['/usr/bin/security', 'find-generic-password', '-w', '-s', 'Chrome Safe Storage'],
    '/',
    {
      env: { PATH: '/usr/bin:/bin' },
    },
  )
  const pw = r.stdout.replace(/\r?\n$/, '')
  if (r.code !== 0 || pw === '')
    throw new Error('The keychain did not give Talos the Chrome key (Allow was not pressed, or Chrome has none).')
  return pw
}

type Offer = { thread: string; profiles: ChromeProfile[] }

export type ImportPrecheck =
  | { handled: false }
  | { handled: true; ok: true; choice: number }
  | { handled: true; ok: false; code: 'bad_frame' | 'card_not_pending'; reason: string }

export class ChromeImportCards {
  private readonly offers = new Map<string, Offer>()

  constructor(
    private readonly ctx: BridgeContext,
    private readonly seams: ChromeImportSeams = {},
  ) {}

  private get chromeDir(): string {
    return this.seams.chromeDir ?? chromeUserDir(this.ctx.env.userHome)
  }

  /** Makes the card in `thread`. The text is what the agent is told. */
  async offer(thread: string): Promise<{ ok: boolean; text: string }> {
    const { ctx } = this
    if (!ctx.browser)
      return { ok: false, text: 'The browser panel is not running on this Mac, so there is nothing to import into.' }
    const found = chromeProfiles(this.chromeDir)
    if (found.length === 0)
      return { ok: false, text: 'No Chrome profiles were found on this Mac. Nothing was offered.' }
    // a card holds DIALOG_MAX_OPTIONS buttons, "Not now" one of them: past that, the profiles used most recently
    const room = DIALOG_MAX_OPTIONS - 1
    const profiles =
      found.length > room ? [...found].sort((a, b) => (b.used ?? 0) - (a.used ?? 0)).slice(0, room) : found
    const more = found.length - profiles.length
    const now = ctx.clock.now()
    const options = [...profiles.map((p) => clipUnits(p.name, DIALOG_LABEL_MAX)), NOT_NOW]
    const dialog: WorkerDialogT = {
      id: `${IMPORT_DIALOG_PREFIX}${newUlid()}`,
      kind: 'agent_question',
      subject:
        more > 0
          ? `${QUESTION} ${more} more Chrome ${more === 1 ? 'profile is' : 'profiles are'} not shown.`
          : QUESTION,
      options,
      cursor: null,
      seen_at: new Date(now).toISOString(),
      expires_at: new Date(now + 24 * 3600_000).toISOString(),
    }
    const card = composeDialogCard({
      card_id: newId('c'),
      dialog,
      thread_id: thread,
      thread_name: threadRef(ctx, thread).name,
      now,
      main: thread === ctx.config.config.default_thread,
    })
    if (!card) return { ok: false, text: 'The card could not be made. Nothing was offered.' }
    try {
      assertFrameFits(cardCreateFrame(now, card))
      ctx.ledger.create(card, 'bridge')
      this.offers.set(card.id, { thread, profiles })
      await ctx.transport.sendDurable(cardCreateFrame(now, card))
      ctx.expiry?.sync()
    } catch (e) {
      this.offers.delete(card.id)
      this.dropCard(card.id, 'send_failed')
      ctx.log.warn('chrome import card not sent', { error: (e as Error).message })
      return { ok: false, text: 'The card could not be sent to the owner. Nothing was offered.' }
    }
    return {
      ok: true,
      text: `The owner was asked in the thread (card ${card.id}). If he picks a Chrome profile, Talos imports its logins itself and posts the count on the card; there is nothing more for you to do.`,
    }
  }

  private isOurs(row: LedgerRow): boolean {
    const p = row.binding.payload as { dialog_id?: unknown; dialog_kind?: unknown } | null | undefined
    return (
      row.binding.kind === 'dialog' &&
      p?.dialog_kind === 'agent_question' &&
      typeof p.dialog_id === 'string' &&
      isChromeImportDialog(p.dialog_id)
    )
  }

  /** Before the ledger sees a card.resolve: only a primary tap on one of the buttons counts. */
  precheck(f: {
    card_id: string
    action: 'primary' | 'kill' | 'revise'
    choice?: number | undefined
    text?: string | undefined
    edited?: unknown
  }): ImportPrecheck {
    const row = this.ctx.ledger.get(f.card_id)
    if (!row || !this.isOurs(row)) return { handled: false }
    if (row.state !== 'pending') return { handled: true, ok: true, choice: f.choice ?? -1 }
    const offer = this.offers.get(f.card_id)
    if (!offer) {
      if (this.ctx.ledger.expire(f.card_id)) this.ctx.expiry?.cancel(f.card_id)
      return { handled: true, ok: false, code: 'card_not_pending', reason: "This offer isn't waiting anymore." }
    }
    const bad = (reason: string): ImportPrecheck => ({ handled: true, ok: false, code: 'bad_frame', reason })
    if (f.action !== 'primary' || f.edited !== undefined || f.text !== undefined)
      return bad('This card is answered with a button.')
    if (f.choice === undefined || f.choice > offer.profiles.length)
      return bad('That is not one of the buttons on this card.')
    return { handled: true, ok: true, choice: f.choice }
  }

  /** The owner's signed answer was taken: "Not now" ends it; a profile is imported, and the counts go on the card. */
  async onResolved(row: LedgerRow, choice: number): Promise<void> {
    const { ctx } = this
    const offer = this.offers.get(row.id)
    this.offers.delete(row.id)
    if (!offer) return
    const profile = offer.profiles[choice]
    const say = (ok: boolean, text: string) => {
      ctx.ledger.finish(row.id, ok)
      ctx.transport
        .sendDurable(
          cardUpdateFrame(ctx.clock.now(), {
            card_id: row.id,
            state: ok ? 'done' : 'failed',
            result: { ok, text, at: new Date(ctx.clock.now()).toISOString() },
          }),
        )
        .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
    }
    if (!profile) return say(true, 'Nothing was imported.')
    const browser = ctx.browser
    if (!browser) return say(false, 'The browser panel stopped before the import.')
    const deps: ImportDeps = {
      chromeDir: this.chromeDir,
      keychainPassword: this.seams.keychainPassword ?? keychainChromePassword,
      cdp: () => browser.openConnection(),
      nowSec: () => Math.floor(ctx.clock.now() / 1000),
    }
    try {
      const r = await importChromeLogins(profile.folder, deps)
      ctx.log.info('chrome logins imported', { imported: r.imported })
      say(true, importReport(r))
    } catch (e) {
      // the sentence is ours (never a cookie, the password or Chrome's own words); anything else is told plainly
      ctx.log.warn('chrome import failed')
      const known = /^(That |The keychain )/.test((e as Error).message)
      say(false, known ? (e as Error).message : 'The import did not finish. Nothing was lost; you can offer it again.')
    }
  }

  /** The bridge is stopping: the offers it still holds are taken back. */
  closeAll(): void {
    for (const id of [...this.offers.keys()]) this.dropCard(id, 'bridge_stopped')
    this.offers.clear()
  }

  private dropCard(id: string, reason: string): void {
    const { ctx } = this
    const row = ctx.ledger.get(id)
    if (row?.state !== 'pending' || !ctx.ledger.expire(id)) return
    ctx.expiry?.cancel(id)
    ctx.transport
      .sendDurable(cardUpdateFrame(ctx.clock.now(), { card_id: id, state: 'expired', reason }))
      .catch((e) => ctx.log.warn('card.update not sent', { error: (e as Error).message }))
  }
}
