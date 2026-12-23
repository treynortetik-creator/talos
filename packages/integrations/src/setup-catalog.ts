// Browser-safe setup catalog: the wizard copy for every integration, with no verifier, poller or node:* import behind it.
// The web app imports this through `@talos-app/integrations/catalog`; the relay's full catalog (catalog.ts) must agree
// with it, which test/setup-catalog.test.ts checks.
import type { IntegrationIdT, SetupSpecT } from '@talos-app/protocol'
import { calendlySetup } from './calendly/setup.ts'
import { forwardSetup } from './forward/setup.ts'
import { gcalSetup } from './gcal/setup.ts'
import { genericAppSetup } from './generic/setup.ts'
import { githubSetup } from './github/setup.ts'
import { MAX_FORWARD_LABEL, MAX_QUERY, renderGmailScript } from './gmail/apps-script.ts'
import { gmailPersonalSetup } from './gmail/setup.ts'
import { gmailWorkSetup } from './gmail_work/setup.ts'
import { heartbeatSetup } from './heartbeat/setup.ts'
import { jiraSetup } from './jira/setup.ts'
import { linearSetup } from './linear/setup.ts'
import { makeSetup } from './make/setup.ts'
import { n8nSetup } from './n8n/setup.ts'
import { peerSetup } from './peer/setup.ts'
import { rssSetup } from './rss/setup.ts'
import { salesforceSetup } from './salesforce/setup.ts'
import { slackSetup } from './slack/setup.ts'
import { stripeSetup } from './stripe/setup.ts'
import { zapierSetup } from './zapier/setup.ts'
import { zoomSetup } from './zoom/setup.ts'

export const setupCatalog: Record<IntegrationIdT, SetupSpecT> = {
  generic: genericAppSetup,
  zapier: zapierSetup,
  make: makeSetup,
  n8n: n8nSetup,
  gmail: gmailPersonalSetup,
  forward: forwardSetup,
  rss: rssSetup,
  github: githubSetup,
  slack: slackSetup,
  jira: jiraSetup,
  gcal: gcalSetup,
  linear: linearSetup,
  stripe: stripeSetup,
  calendly: calendlySetup,
  gmail_work: gmailWorkSetup,
  zoom: zoomSetup,
  salesforce: salesforceSetup,
  heartbeat: heartbeatSetup,
  peer: peerSetup,
}

/**
 * The wizard's list, and the filters of every connection page: a spec with `retired` is only for the
 * second. `peer` (linked agents) is in neither: it has its own pairing flow, and until P2 nothing can connect.
 */
export function listSetupSpecs(): SetupSpecT[] {
  return Object.values(setupCatalog).filter((s) => s.id !== 'peer')
}

export { slackBotManifestUrl, slackManifestUrl } from './slack/manifest.ts'
export { slackBot } from './slack/setup.ts'

/** `query` and `forwardLabel` are the Gmail setup's own fields (`query`, `forward_label`); the other scripts take neither. */
export type ScriptVars = { hookUrl: string; claimCode: string; query?: string; forwardLabel?: string }

/** What is wrong with the setup fields that go into a script, by field key, in words for the owner. Empty when it can be made. */
export function setupScriptProblems(templateId: string, fields: Record<string, string>): Record<string, string> {
  if (templateId !== 'gmail' && templateId !== 'gmail_work') return {}
  const problems: Record<string, string> = {}
  if ((fields.query ?? '').trim().length > MAX_QUERY)
    problems.query = `That search is too long. Use ${MAX_QUERY} characters or fewer.`
  if ((fields.forward_label ?? '').trim().length > MAX_FORWARD_LABEL)
    problems.forward_label = `That label is too long. Use ${MAX_FORWARD_LABEL} characters or fewer.`
  return problems
}

/** The Apps Script text for a `script` setup step (`template_id`), or null for an unknown template. */
export function renderSetupScript(templateId: string, vars: ScriptVars): string | null {
  switch (templateId) {
    case 'gmail':
    case 'gmail_work':
      return renderGmailScript(vars)
    default:
      return null
  }
}
