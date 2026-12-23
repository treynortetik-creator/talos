import type { SetupSpecT } from '@talos-app/protocol'
import { gmailSetup } from '../gmail/setup.ts'

export const WORK_ASK_NOTE = 'Ask your IT team before connecting these.'

export const gmailWorkSetup: SetupSpecT = gmailSetup({
  id: 'gmail_work',
  name: 'Gmail (work)',
  blurb: `New work mail, via a small Google script. Off until you turn it on. ${WORK_ASK_NOTE}`,
  category: 'work',
  // The only integration still set up with a pasted script: Zapier, Make and n8n are personal integrations, so work mail sent
  // through them would skip the work switch, the work thread and the work retention rule.
  steps: [
    // The work account's admin may restrict Apps Script and external requests: say so before anything else.
    {
      type: 'text',
      md: `**${WORK_ASK_NOTE}** The script runs inside your work Google account and sends a short preview of each new message to your own relay. Some workplaces block Apps Script or outside requests; if Google refuses, stop here.`,
    },
    {
      type: 'text',
      md: 'About 3 minutes. **1.** Open Google Apps Script and choose **New project**. **2.** Delete what is there and paste the script below. It holds a one-time code, not your secret, and stops working after the first run. **3.** Choose `install` and tap **Run**. Google asks for permission: tap **Allow**. **4.** Done. New mail shows up within 5 minutes.',
    },
  ],
  // the search and the label the owner types are part of the script, so it comes after them
  after: [
    {
      type: 'link',
      label: 'Open Google Apps Script',
      href_template: 'https://script.google.com/home/projects/create',
    },
    { type: 'script', template_id: 'gmail' },
  ],
})
