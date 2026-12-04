// Each signed read's rate bucket (auth/limits.ts); a read not listed here uses 'memory'. An upload also waits longer: the Mac
// fetches up to 50 MB first (FILES_PUT_ANSWER_MS, set where the reads are registered in hub.ts).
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
}
