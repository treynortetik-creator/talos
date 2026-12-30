// One module per IntegrationId (spec 7.5). The browser-safe half of this table, the setup specs, is `setup-catalog.ts`.
import type { IntegrationIdT } from '@talos-app/protocol'
import { integration as calendly } from './calendly/index.ts'
import { integration as forward } from './forward/index.ts'
import { integration as gcal } from './gcal/index.ts'
import { integration as generic, genericFamilyModule } from './generic/index.ts'
import { integration as github } from './github/index.ts'
import { integration as gmail } from './gmail/index.ts'
import { integration as gmail_work } from './gmail_work/index.ts'
import { integration as heartbeat } from './heartbeat/index.ts'
import { integration as jira } from './jira/index.ts'
import { integration as linear } from './linear/index.ts'
import { makeSetup } from './make/setup.ts'
import { n8nSetup } from './n8n/setup.ts'
import { integration as peer } from './peer/index.ts'
import { integration as rss } from './rss/index.ts'
import { integration as salesforce } from './salesforce/index.ts'
import { integration as slack } from './slack/index.ts'
import { integration as stripe } from './stripe/index.ts'
import type { IntegrationModule } from './types.ts'
import { zapierSetup } from './zapier/setup.ts'
import { integration as zoom } from './zoom/index.ts'

export const catalog: Record<IntegrationIdT, IntegrationModule> = {
  generic,
  zapier: genericFamilyModule(zapierSetup),
  make: genericFamilyModule(makeSetup),
  n8n: genericFamilyModule(n8nSetup),
  gmail,
  forward,
  rss,
  github,
  slack,
  jira,
  gcal,
  linear,
  stripe,
  calendly,
  gmail_work,
  zoom,
  salesforce,
  heartbeat,
  peer,
}
