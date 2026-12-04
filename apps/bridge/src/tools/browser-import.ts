// `browser_import_logins`: offers the owner to copy the logins of his Chrome into the browser panel's browser, so he does not
// sign in to every site again. It only raises a card (browser/import-cards.ts); the owner's tap on one of his Chrome profiles
// is the approval, and Talos does the rest and writes the count on the card.
import { fail, ok, postThreadArg, threadProps } from './common.ts'
import { NOT_FOR_WORKERS, type ToolRecord } from './define.ts'

export const browserImportLogins: ToolRecord = {
  name: 'browser_import_logins',
  group: 'browser',
  headless: false,
  ...NOT_FOR_WORKERS,
  instructions:
    'To let the owner skip signing in again to sites in the browser panel, offer `browser_import_logins` when he asks for it or keeps hitting login pages: it raises a card where he picks which of his Chrome profiles to copy logins from. macOS then asks him once to allow access; Talos does the import itself and writes the count on the card, so you do nothing after calling it.',
  told: ['main'],
  liveOnly: true,
  description:
    "Offer to import the owner's Chrome logins (cookies) into the browser panel's browser. Raises a card in the thread listing his Chrome profiles; only his tap on a profile starts the import. Needs the browser panel running on his Mac. Say what you offered; do not call it twice for the same ask.",
  inputSchema: { type: 'object', properties: { ...threadProps }, additionalProperties: false },
  async handler(ctx, args) {
    if (!ctx.chromeImport)
      return fail('The browser panel is not running on this Mac, so there is nothing to import into.')
    const thread = args.thread_id || args.chat_id ? postThreadArg(ctx, args) : ctx.config.config.default_thread
    const r = await ctx.chromeImport.offer(thread)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}
