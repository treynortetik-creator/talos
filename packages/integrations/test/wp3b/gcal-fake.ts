// A just-enough fake of Apps Script's Calendar globals so the REAL rendered script runs in a Node vm.
import { createHash, createHmac, randomUUID } from 'node:crypto'
import vm from 'node:vm'

export type FakeEvent = {
  id: string
  title: string
  start: number
  end: number
  location?: string
  status?: string
  creator?: string
  /** An occurrence of a repeating series (also true when other events share the id). */
  recurring?: boolean
  /** Defaults to the fixture slot. Give instances explicit ids when reordering or removing siblings. */
  instanceId?: string
}
export type Posted = { url: string; body: string; headers: Record<string, string> }

const signed = (b: Uint8Array | Buffer): number[] => [...b].map((x) => (x > 127 ? x - 256 : x))
const unsigned = (a: number[] | Uint8Array): Buffer => Buffer.from([...a].map((x) => x & 255))

export function makeCalendarGas(args: {
  script: string
  events: () => FakeEvent[]
  props?: Record<string, string>
  /** Throw from setProperty when a value is longer than this (the real cap is 9 KB). */
  maxProp?: number
  /** The status the hook endpoint answers with (default 200). */
  hookStatus?: () => number
  /** Deleted events that getEventById still returns, as some reports say the real one does (getEvents never lists them). */
  deleted?: () => FakeEvent[]
}) {
  const props = new Map(Object.entries(args.props ?? {}))
  const posted: Posted[] = []
  const ev = (e: FakeEvent) => ({
    getId: () => e.id,
    getTitle: () => e.title,
    getStartTime: () => new Date(e.start),
    getEndTime: () => new Date(e.end),
    getLocation: () => e.location ?? '',
    getMyStatus: () => e.status ?? 'YES',
    getCreators: () => (e.creator ? [e.creator] : []),
    isRecurringEvent: () => e.recurring === true || args.events().filter((x) => x.id === e.id).length > 1,
  })
  const instances = () =>
    args.events().map((e, index) => ({
      id: e.instanceId ?? `${e.id}_${index}`,
      iCalUID: e.id,
      recurringEventId: ev(e).isRecurringEvent() ? e.id : undefined,
      start: { dateTime: new Date(e.start).toISOString() },
      status: 'confirmed',
    }))
  const ctx: Record<string, unknown> = {
    Calendar: {
      Events: {
        list: (_calendar: string, query: { timeMin: string; timeMax: string }) => ({
          items: instances().filter((e) => e.start.dateTime >= query.timeMin && e.start.dateTime < query.timeMax),
        }),
        get: (_calendar: string, id: string) => instances().find((e) => e.id === id) ?? { id, status: 'cancelled' },
      },
    },
    console: { log() {}, warn() {}, error() {} },
    CalendarApp: {
      getDefaultCalendar: () => ({
        // the real one returns null for a deleted event, and the first instance for a series
        getEventById: (id: string) => {
          const e = [...args.events(), ...(args.deleted?.() ?? [])]
            .filter((x) => x.id === id)
            .sort((a, b) => a.start - b.start)[0]
          return e ? ev(e) : null
        },
        getEvents: (from: Date, to: Date) =>
          args
            .events()
            .filter((e) => e.end > from.getTime() && e.start < to.getTime())
            .sort((a, b) => a.start - b.start)
            .map(ev),
      }),
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k: string) => props.get(k) ?? null,
        setProperty: (k: string, v: string) => {
          if (args.maxProp !== undefined && v.length > args.maxProp) throw new Error('Argument too large')
          props.set(k, v)
        },
        setProperties(values: Record<string, string>) {
          for (const [k, v] of Object.entries(values)) this.setProperty(k, v)
        },
        deleteAllProperties: () => props.clear(),
      }),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ScriptApp: {
      getProjectTriggers: () => [],
      deleteTrigger() {},
      newTrigger: () => ({
        forUserCalendar: () => ({ onEventUpdated: () => ({ create() {} }) }),
        timeBased: () => ({ everyMinutes: () => ({ create() {} }) }),
      }),
    },
    Session: { getActiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    Utilities: {
      MacAlgorithm: { HMAC_SHA_256: 'HMAC_SHA_256' },
      DigestAlgorithm: { MD5: 'MD5' },
      getUuid: () => randomUUID(),
      computeDigest: (_alg: string, s: string) => signed(createHash('md5').update(s).digest()),
      base64Decode: (s: string) => signed(Buffer.from(s, 'base64')),
      base64Encode: (b: number[] | string) => (typeof b === 'string' ? Buffer.from(b) : unsigned(b)).toString('base64'),
      newBlob: (s: string) => ({ getBytes: () => signed(Buffer.from(s, 'utf8')) }),
      computeHmacSignature: (_alg: string, data: number[], key: number[]) =>
        signed(createHmac('sha256', unsigned(key)).update(unsigned(data)).digest()),
    },
    UrlFetchApp: {
      fetch(url: string, opts: { payload: number[] | string; headers?: Record<string, string> }) {
        const payload = typeof opts.payload === 'string' ? Buffer.from(opts.payload) : unsigned(opts.payload)
        if (url.endsWith('/claim')) return { getResponseCode: () => 200, getContentText: () => '{"secret":"whsec_x"}' }
        posted.push({ url, body: payload.toString('utf8'), headers: opts.headers ?? {} })
        return { getResponseCode: () => args.hookStatus?.() ?? 200, getContentText: () => '' }
      },
    },
  }
  vm.createContext(ctx)
  vm.runInContext(args.script, ctx)
  return { props, posted, run: (code: string) => vm.runInContext(code, ctx) as unknown }
}
