import type pg from 'pg';
import { withUser } from './db.ts';
import { isoZ } from './time.ts';
import { capital, loadCtx, pageRef, type Ctx } from './shape.ts';

/** API.md section 13. The titles are also in the database (nyx.setup_title) for the page bodies; a test keeps the two equal. */
export const QUESTIONS = [
  { key: 'name_voice', title: 'What to call the assistant, and how it should talk' },
  { key: 'work_team', title: 'What you really do, and who is on the team' },
  { key: 'off_plate', title: 'What to take off your plate' },
  { key: 'never', title: 'What it must never do' },
  { key: 'hours_brief', title: 'Your hours, and when you want the brief' },
  { key: 'working_on', title: 'Three things you are working on' },
] as const;
export const SOURCE_KINDS = ['mail', 'calendar', 'files', 'chat', 'meetings'] as const;
export const PAUSE_MS = 10 * 60_000;
export const MAX_ANSWER = 4000;

interface Row {
  answers: Record<string, { answer: string; answered_at: string }>;
  current_question: number | null; sources: { kind: string; on: boolean }[];
  last_activity_at: Date | null; done: boolean; done_at: Date | null; first_pages: string[];
}

export interface SetupEnv { nowMs: number; publicUrl: string; resource: string }

/** One query for the set-up row, the connection, the brief settings and "has a brief"; one more for the three pages once done. */
export const STATUS_SQL = `select s.answers, s.current_question, s.sources, s.last_activity_at, s.done, s.done_at, s.first_pages,
            (select to_jsonb(k) from nyx.setup_connection($2) k) as conn,
            (select brief_time from nyx.user_settings where user_id = $1) as brief_time,
            case when s.done then exists (select 1 from nyx.pages where owner_user = $1 and page_type = 'brief') else false end as has_brief
       from (select 1) x left join nyx.setup s on s.user_id = $1`;

export async function setupStatus(ctx: Ctx, env: SetupEnv) {
  const { c } = ctx;
  const r = (await c.query(STATUS_SQL, [ctx.me, env.resource])).rows[0];
  const row: Row = {
    answers: r.answers ?? {}, current_question: r.current_question ?? null, sources: r.sources ?? [], last_activity_at: r.last_activity_at ?? null,
    done: r.done ?? false, done_at: r.done_at ?? null, first_pages: r.first_pages ?? [],
  };
  const conn = r.conn as { connected: boolean; since: string | null; last_seen_at: string | null };
  const answered = QUESTIONS.filter((_, i) => row.answers[String(i + 1)] !== undefined).length;
  const quietMs = row.last_activity_at ? Math.max(0, env.nowMs - new Date(row.last_activity_at).getTime()) : 0;
  const hasAnswers = answered > 0;
  const state = row.done ? 'done'
    : !conn.connected ? 'not_connected'
    : answered === 6 ? 'ready_to_check'
    : !hasAnswers ? 'connected'
    : quietMs >= PAUSE_MS ? 'paused' : 'asking';

  const mcpUrl = `${env.publicUrl}/mcp`;
  const onByKind = new Map(row.sources.map((s) => [s.kind, s.on]));
  let pages: unknown[] = [];
  if (row.done && row.first_pages.length) {
    const rows = (await c.query(
      `select p.*, ou.display_name as owner_name, null::text as team_name from nyx.pages p left join nyx.users ou on ou.id = p.owner_user
        where p.id = any ($1::uuid[]) and p.owner_user = $2`, [row.first_pages, ctx.me])).rows;
    const byId = new Map(rows.map((p) => [p.id as string, p]));
    pages = row.first_pages.filter((id) => byId.has(id)).map((id) => pageRef(ctx, byId.get(id)));
  }
  const never = row.answers['4']?.answer;
  return {
    state,
    connection: { connected: conn.connected, since: conn.since ? isoZ(conn.since) : null, last_seen_at: conn.last_seen_at ? isoZ(conn.last_seen_at) : null, signed_in_as: ctx.name },
    connect: { mcp_url: mcpUrl, lines: [`claude mcp add --transport http --scope user nyx ${mcpUrl}`, 'claude mcp login nyx'] },
    sources: SOURCE_KINDS.filter((k) => onByKind.has(k)).map((k) => ({ kind: k, name: capital(k), on: onByKind.get(k) === true })),
    questions: QUESTIONS.map((q, i) => {
      const n = i + 1; const a = row.answers[String(n)];
      return {
        n, key: q.key, title: q.title,
        state: !row.done && row.current_question === n ? 'asking' : a ? 'answered' : 'not_yet',
        answer: a ? a.answer : null, answered_at: a ? isoZ(a.answered_at) : null,
      };
    }),
    answered, total: 6, current_question: row.done ? null : row.current_question,
    last_activity_at: row.last_activity_at ? isoZ(row.last_activity_at) : null,
    quiet_minutes: state === 'asking' || state === 'paused' ? Math.floor(quietMs / 60_000) : 0,
    missing_required: never !== undefined && never.trim() !== '' ? [] : ['never'],
    done: row.done, done_at: row.done_at ? isoZ(row.done_at) : null,
    first_pages: pages,
    brief: { time: r.brief_time ?? '07:30', time_zone: ctx.tz, first: !row.done ? 'none' : r.has_brief ? 'arrived' : 'making' },
  };
}

// ---------------------------------------------------------------- the MCP tool
/** NX codes are the ones runTool shows the caller as plain text. */
const bad = (m: string): never => { throw Object.assign(new Error(m), { code: 'NX422' }); };

/** Progress as text for the assistant. Answer text is returned to the owner's own assistant only; it is never logged or audited. */
export function progressText(s: Awaited<ReturnType<typeof setupStatus>>): string {
  const L = [`Nyx set-up: ${s.state}. ${s.answered} of 6 answered.${s.current_question ? ` Asking question ${s.current_question} now.` : ''}`];
  for (const q of s.questions) L.push(`${q.n}. ${q.title}: ${q.state === 'answered' || q.answer !== null ? 'answered' : q.state === 'asking' ? 'asking now' : 'not yet'}`);
  if (s.missing_required.length) L.push('Missing before finish: question 4 (what it must never do) has no answer.');
  L.push(s.sources.length ? `Sources: ${s.sources.map((x) => `${x.kind} ${x.on ? 'on' : 'off'}`).join(', ')}` : 'Sources: not reported yet');
  if (s.done) L.push('Set-up is finished.');
  else if (s.answered === 6 && !s.missing_required.length) L.push('All six are answered. Read the answers back to the person, then call finish.');
  return L.join('\n');
}

/** The activity stamp: its own committed transaction, made before the call, so a refused call keeps it. */
export const setupTouch = (pool: pg.Pool, userId: string) =>
  withUser(pool, userId, (c) => c.query('select nyx.setup_touch()')).catch(() => {});

export async function nyxSetup(c: pg.PoolClient, userId: string, a: Record<string, unknown>, env: SetupEnv): Promise<string> {
  const action = a.action;
  const ctxOf = () => loadCtx(c, userId);
  const question = (v: unknown, optional = false): number | null => {
    if (v === undefined || v === null) { if (optional) return null; return bad('question is required (1 to 6)'); }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 6) return bad('question must be a whole number from 1 to 6');
    return v;
  };
  switch (action) {
    case 'status': {
      return progressText(await setupStatus(await ctxOf(), env));
    }
    case 'save': {
      const q = question(a.question)!;
      if (typeof a.answer !== 'string') bad('answer must be text');
      if ([...(a.answer as string)].length > MAX_ANSWER) bad(`answer must be at most ${MAX_ANSWER} characters`);
      await c.query('select nyx.setup_save($1, $2)', [q, a.answer]);
      const s = (await c.query('select current_question from nyx.setup where user_id = $1', [userId])).rows[0];
      return `Saved the draft for question ${q}.${s.current_question ? ` Next is question ${s.current_question}.` : ' All six are answered.'}`;
    }
    case 'next': {
      const q = (await c.query('select nyx.setup_next($1) as q', [question(a.question, true)])).rows[0].q as number;
      return `Now asking question ${q}: ${QUESTIONS[q - 1].title}`;
    }
    case 'sources': {
      if (!Array.isArray(a.sources)) bad('sources must be a list of { kind, on }');
      await c.query('select nyx.setup_sources($1::jsonb)', [JSON.stringify(a.sources)]);
      return 'Recorded which sources you can read.';
    }
    case 'finish': {
      await c.query('select nyx.setup_finish()');
      const s = await setupStatus(await ctxOf(), env);
      const titles = (s.first_pages as { id: string; title: string }[]).map((p) => `- ${p.id} | ${p.title}`);
      return ['Set-up is finished. Three pages are saved in Mine:', ...titles].join('\n');
    }
    default: return bad('action must be status, save, next, sources or finish');
  }
}
