-- Runs as nyx_owner. Set-up: the person's own MCP connection writes the draft answers; the web only reads (own row, RLS).
-- nyx_app keeps select on nyx.setup and gets no insert or update: every write is one of the definer functions below, keyed on nyx.me().
-- answers is { "<n>": { "answer": text, "answered_at": iso } }. Answer text never goes into the audit: only the question number.

alter table nyx.setup add column first_pages jsonb not null default '[]';
alter table nyx.setup add constraint setup_shape check (
  jsonb_typeof(answers) = 'object' and jsonb_typeof(sources) = 'array' and jsonb_typeof(first_pages) = 'array'
  and (current_question is null or current_question between 1 and 6));

create function nyx.setup_title(p_n int) returns text
  language sql immutable set search_path = pg_catalog, nyx, pg_temp as $$
  select (array[
    'What to call the assistant, and how it should talk',
    'What you really do, and who is on the team',
    'What to take off your plate',
    'What it must never do',
    'Your hours, and when you want the brief',
    'Three things you are working on'])[p_n]
$$;

-- The row for the caller, locked; created on first use. Refuses a caller who is nobody.
-- Not a definer function itself: it runs with the rights of the definer function that calls it, and nobody else may call it.
create function nyx.setup_row() returns nyx.setup
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
declare me uuid := nyx.me(); r nyx.setup;
begin
  if me is null then raise exception 'not allowed' using errcode = 'NX403'; end if;
  insert into nyx.setup (user_id) values (me) on conflict (user_id) do nothing;
  select * into r from nyx.setup where user_id = me for update;
  return r;
end $$;

-- (Every call's activity stamp is a separate transaction made by the tool before the call, so a refusal keeps it: see setupTouch.)
-- The first unanswered question after p_after, wrapping round; null when all six are answered.
create function nyx.setup_unanswered(p_answers jsonb, p_after int default 0) returns int
  language sql immutable set search_path = pg_catalog, nyx, pg_temp as $$
  select coalesce(
    (select min(n) from generate_series(p_after + 1, 6) n where not p_answers ? n::text),
    (select min(n) from generate_series(1, 6) n where not p_answers ? n::text))
$$;

create function nyx.setup_touch() returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  perform nyx.setup_row();
  update nyx.setup set last_activity_at = pg_catalog.now() where user_id = nyx.me();
end $$;

create function nyx.setup_save(p_q int, p_answer text) returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare r nyx.setup; ans jsonb;
begin
  r := nyx.setup_row();
  if p_q is null or p_q not between 1 and 6 then raise exception 'question must be 1 to 6' using errcode = 'NX422'; end if;
  if p_answer is null or pg_catalog.length(p_answer) > 4000 then raise exception 'answer must be text of at most 4,000 characters' using errcode = 'NX422'; end if;
  if r.done then raise exception 'set-up is finished' using errcode = 'NX409'; end if;
  ans := r.answers || pg_catalog.jsonb_build_object(p_q::text,
    pg_catalog.jsonb_build_object('answer', p_answer, 'answered_at', pg_catalog.to_char(pg_catalog.now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')));
  update nyx.setup set answers = ans, current_question = nyx.setup_unanswered(ans, p_q), last_activity_at = pg_catalog.now() where user_id = r.user_id;
  insert into nyx.audit_log (user_id, action, place, detail) values (r.user_id, 'setup_save', 'mine', pg_catalog.jsonb_build_object('question', p_q));
end $$;

create function nyx.setup_next(p_q int default null) returns int
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare r nyx.setup; q int;
begin
  r := nyx.setup_row();
  if p_q is not null and p_q not between 1 and 6 then raise exception 'question must be 1 to 6' using errcode = 'NX422'; end if;
  if r.done then raise exception 'set-up is finished' using errcode = 'NX409'; end if;
  q := coalesce(p_q, nyx.setup_unanswered(r.answers, 0));
  if q is null then raise exception 'All six are answered; pass question 1 to 6' using errcode = 'NX422'; end if;
  update nyx.setup set current_question = q, last_activity_at = pg_catalog.now() where user_id = r.user_id;
  return q;
end $$;

create function nyx.setup_sources(p_sources jsonb) returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare r nyx.setup; e jsonb; clean jsonb := '[]'; seen text[] := '{}';
begin
  r := nyx.setup_row();
  if jsonb_typeof(p_sources) <> 'array' or jsonb_array_length(p_sources) > 5 then raise exception 'sources must be a list of at most 5' using errcode = 'NX422'; end if;
  for e in select * from jsonb_array_elements(p_sources) loop
    if jsonb_typeof(e) <> 'object' or (e - 'kind' - 'on') <> '{}'::jsonb
       or jsonb_typeof(e -> 'kind') is distinct from 'string' or jsonb_typeof(e -> 'on') is distinct from 'boolean'
       or not ((e ->> 'kind') = any (array['mail', 'calendar', 'files', 'chat', 'meetings'])) then
      raise exception 'each source needs kind (mail, calendar, files, chat or meetings) and on (true or false)' using errcode = 'NX422';
    end if;
    if (e ->> 'kind') = any (seen) then raise exception 'each kind only once' using errcode = 'NX422'; end if;
    seen := seen || (e ->> 'kind');
    clean := clean || jsonb_build_array(jsonb_build_object('kind', e ->> 'kind', 'on', (e ->> 'on')::boolean));
  end loop;
  update nyx.setup set sources = clean, last_activity_at = pg_catalog.now() where user_id = r.user_id;
end $$;

-- Three Mine pages in one transaction, then done. A second call changes nothing and returns the same page ids.
create function nyx.setup_finish() returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  r nyx.setup; me uuid;
  spec jsonb := '[["How to work with me", [1,3,4,5]], ["My work", [2]], ["My open items", [6]]]';
  s jsonb; n jsonb; body text; pid uuid; ids jsonb := '[]';
begin
  r := nyx.setup_row(); me := r.user_id;
  if r.done then return r.first_pages; end if;
  if (select count(*) from generate_series(1, 6) q where r.answers ? q::text) <> 6 then
    raise exception 'all six questions need an answer before finishing' using errcode = 'NX409';
  end if;
  if pg_catalog.btrim(coalesce(r.answers -> '4' ->> 'answer', '')) = '' then
    raise exception 'question 4 (what it must never do) needs an answer before finishing' using errcode = 'NX409';
  end if;
  for s in select * from jsonb_array_elements(spec) loop
    body := '';
    for n in select * from jsonb_array_elements(s -> 1) loop
      body := body || case when body = '' then '' else E'\n\n' end
        || '## ' || nyx.setup_title((n #>> '{}')::int) || E'\n\n' || (r.answers -> (n #>> '{}') ->> 'answer');
    end loop;
    insert into nyx.pages (place, owner_user, title, one_line, body, checked_date)
      values ('mine', me, s ->> 0, '', body,
        (pg_catalog.now() at time zone coalesce((select u.time_zone from nyx.users u where u.id = me), 'UTC'))::date) returning id into pid;
    insert into nyx.audit_log (user_id, action, place, page_id, detail)
      values (me, 'create', 'mine', pid, pg_catalog.jsonb_build_object('from', 'setup'));
    ids := ids || to_jsonb(pid::text);
  end loop;
  update nyx.setup set done = true, done_at = pg_catalog.now(), current_question = null, first_pages = ids, last_activity_at = pg_catalog.now() where user_id = me;
  return ids;
end $$;

-- A live grant for this resource, and the first and last /mcp call.
create function nyx.setup_connection(p_resource text) returns table (connected boolean, since timestamptz, last_seen_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (select 1 from nyx.oauth_families f where f.user_id = nyx.me() and f.revoked_at is null and f.resource = p_resource),
         (select m.since from nyx.mcp_connections m where m.user_id = nyx.me()),
         (select m.last_seen_at from nyx.mcp_connections m where m.user_id = nyx.me())
   where nyx.me() is not null
$$;

revoke all on function nyx.setup_title(int), nyx.setup_unanswered(jsonb, int), nyx.setup_row(), nyx.setup_touch(), nyx.setup_save(int, text), nyx.setup_next(int), nyx.setup_sources(jsonb),
  nyx.setup_finish(), nyx.setup_connection(text) from public;
grant execute on function nyx.setup_touch(), nyx.setup_save(int, text), nyx.setup_next(int), nyx.setup_sources(jsonb),
  nyx.setup_finish(), nyx.setup_connection(text) to nyx_app;
