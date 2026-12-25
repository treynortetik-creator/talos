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
  instructions: null,
  told: [],
  liveOnly: true,
  description:
    "Copy the owner's Chrome logins (cookies) into the browser panel, when they ask for it or keep hitting login pages. Shows a card where they pick a Chrome profile; macOS asks them once, Talos imports and writes the count on the card. You do nothing more. Needs the browser panel running on their Mac.",
  inputSchema: { type: 'object', properties: { ...threadProps }, additionalProperties: false },
  async handler(ctx, args) {
    if (!ctx.chromeImport)
      return fail('The browser panel is not running on this Mac, so there is nothing to import into.')
    const thread = args.thread_id || args.chat_id ? postThreadArg(ctx, args) : ctx.config.config.default_thread
    const r = await ctx.chromeImport.offer(thread)
    return r.ok ? ok(r.text) : fail(r.text)
  },
}
