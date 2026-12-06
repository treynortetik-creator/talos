// Per-socket rate buckets and timeouts for the relay's signed reads. Other reads use the default memory bucket and timeout.
import { FILES_PUT_ANSWER_MS, READINESS_ANSWER_MS } from '@talos-app/protocol'

export const READ_ANSWER_MS: Partial<Record<string, number>> = {
  'files.put': FILES_PUT_ANSWER_MS,
  'readiness.request': READINESS_ANSWER_MS,
}

export const READ_BUCKETS: Partial<Record<string, string>> = {
  'search.query': 'search',
  'files.sent': 'search', // a query over the Mac's history, like search
  'speak.request': 'speak',
  'voice.local': 'speak', // a status poll every couple of seconds while a download runs
  'fs.list': 'folders',
  'files.list': 'files',
  'files.read': 'files',
  'agents_md.read': 'files',
  'agents_md.write': 'files',
  'files.put': 'files',
  'bug.context': 'bug_context',
  'thread.trace.request': 'trace', // polled every couple of seconds while the sheet is open
}
