-- Runs as nyx_owner. Proposals for the REST layer (API.md section 11): an asked reviewer, questions (changes_requested),
-- expiry after 7 days, revisions, a history of events, and one set of rules shared by the MCP tools and REST.
-- The column `reviewer` (the person who decided) is now `decided_by`, as API.md 18 says; `reviewer_id` is the person asked.
alter table nyx.proposals rename column reviewer to decided_by;

-- "Now" for expiry. In production this is now(). Only a test database replaces this function (test/helpers.ts) with one that follows
-- the test server's fake clock, so no setting a session can make moves the clock here.
create function nyx.now() returns timestamptz
  language sql stable set search_path = pg_catalog as $$
  select pg_catalog.now()
$$;
revoke execute on function nyx.now() from public;
grant execute on function nyx.now() to nyx_app;

alter table nyx.proposals drop constraint proposals_state_check;
alter table nyx.proposals add constraint proposals_state_check
  check (state in ('open', 'changes_requested', 'merged', 'rejected', 'withdrawn', 'expired'));
alter table nyx.proposals add column reviewer_id uuid references nyx.users (id);
alter table nyx.proposals add column expires_at timestamptz not null default (nyx.now() + interval '7 days');
alter table nyx.proposals add column revision int not null default 1;
alter table nyx.proposals add column replaces_id uuid references nyx.proposals (id);
alter table nyx.proposals add column section text;
alter table nyx.proposals add column owner_notified_at timestamptz;
alter table nyx.proposals add column decided_as text check (decided_as in ('owner', 'curator'));
alter table nyx.proposals alter column created_at set default nyx.now();
create index proposals_reviewer_idx on nyx.proposals (reviewer_id) where state in ('open', 'changes_requested');

create table nyx.proposal_events (
  id bigint generated always as identity primary key,
  proposal_id uuid not null references nyx.proposals (id),
  at timestamptz not null default nyx.now(),
  kind text not null check (kind in ('created', 'asked', 'answered', 'handed_on', 'approved', 'rejected', 'withdrawn', 'expired', 'resubmitted')),
  by_user uuid references nyx.users (id),
  note text
);
create index proposal_events_idx on nyx.proposal_events (proposal_id, id);
alter table nyx.proposal_events enable row level security; alter table nyx.proposal_events force row level security;
-- An event is readable exactly when its proposal is (the proposals policy is the one read rule).
create policy proposal_events_read on nyx.proposal_events for select to nyx_app
  using (exists (select 1 from nyx.proposals p where p.id = proposal_events.proposal_id));
grant select on nyx.proposal_events to nyx_app;

create function nyx.proposals_after_insert() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  insert into nyx.proposal_events (proposal_id, at, kind, by_user) values (new.id, new.created_at, 'created', new.proposer);
  if new.replaces_id is not null then
    insert into nyx.proposal_events (proposal_id, at, kind, by_user, note) values (new.id, new.created_at, 'resubmitted', new.proposer, null);
  end if;
  return null;
end
$$;
create trigger proposals_after_insert after insert on nyx.proposals
  for each row execute function nyx.proposals_after_insert();
revoke execute on function nyx.proposals_after_insert() from public;

-- Why the caller may decide here: 'owner' (owns the page and can still read it) and/or 'curator'.
create function nyx.decide_roles(p_place text, p_team uuid, p_page uuid) returns text[]
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select pg_catalog.array_remove(array[
    case when nyx.me() is not null and p_page is not null and exists (
      select 1 from nyx.pages p where p.id = p_page and p.owner_user = nyx.me() and nyx.can_read(p.place, p.owner_user, p.team_id)) then 'owner' end,
    case when nyx.me() is not null and nyx.is_curator(case when p_place = 'company' then '00000000-0000-0000-0000-00000000c0c0'::uuid else p_team end) then 'curator' end
  ], null)
$$;

-- May this person (not the caller) decide here? Used to check an asked reviewer. Says yes or no, nothing else.
create function nyx.can_decide_user(p_user uuid, p_place text, p_team uuid, p_page uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select nyx.me() is not null
     and exists (select 1 from nyx.users u where u.id = p_user and not u.disabled)
     and ((p_page is not null and exists (
             select 1 from nyx.pages p where p.id = p_page and p.owner_user = p_user
              and (p.place = 'company' or exists (select 1 from nyx.team_members m where m.team_id = p.team_id and m.user_id = p_user))))
          or exists (select 1 from nyx.team_members m where m.user_id = p_user and m.curator
                      and m.team_id = case when p_place = 'company' then '00000000-0000-0000-0000-00000000c0c0'::uuid else p_team end))
$$;

-- ---------------------------------------------------------------- the decisions (shared by MCP and REST)
-- Is this person (not the caller) allowed into the place now? Not disabled, and a member of the team (anyone for the company).
create function nyx.user_has_place(p_user uuid, p_place text, p_team uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select nyx.me() is not null and exists (select 1 from nyx.users u where u.id = p_user and not u.disabled)
     and (p_place = 'company' or exists (select 1 from nyx.team_members m where m.team_id = p_team and m.user_id = p_user))
$$;
revoke execute on function nyx.user_has_place(uuid, text, uuid) from public;
grant execute on function nyx.user_has_place(uuid, text, uuid) to nyx_app;

drop function nyx.merge_proposal(uuid, text);
-- p_today: the approver's own date (checked_date, and review_by 180 days on); the database's date when not given (MCP).
create function nyx.merge_proposal(p_id uuid, p_note text default null, p_today date default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  pg nyx.pages%rowtype;
  new_id uuid;
  new_version int;
  is_self boolean;
  roles text[];
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'only the page owner or a curator can merge this proposal' using errcode = 'NX403';
  end if;
  if pr.state <> 'open' then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.expires_at <= nyx.now() then
    raise exception 'proposal is already expired' using errcode = 'NX409', hint = 'decided';
  end if;
  -- Approving what someone suggested who can no longer see this place is refused; the reviewer can still reject it.
  if not nyx.user_has_place(pr.proposer, pr.place, pr.team_id) then
    raise exception 'The person who suggested this can no longer see this place' using errcode = 'NX409', hint = 'proposer_left';
  end if;
  roles := nyx.decide_roles(pr.place, pr.team_id, pr.page_id);

  if pr.page_id is not null then
    select * into pg from nyx.pages where id = pr.page_id for update;
    if pg.version <> pr.base_version then
      raise exception 'stale proposal: written against version %, the page is now at version %; propose again',
        pr.base_version, pg.version using errcode = 'NX409', hint = 'moved';
    end if;
    update nyx.pages set
      title = coalesce(pr.title, title),
      one_line = coalesce(pr.one_line, one_line),
      aliases = coalesce(pr.aliases, aliases),
      body = coalesce(pr.body, body),
      section = coalesce(pr.section, section),
      source = pr.source,
      source_date = pr.source_date,
      checked_date = coalesce(p_today, current_date),
      review_by = coalesce(p_today, current_date) + 180
     where id = pg.id
     returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  else
    insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, section, source, source_date,
                           checked_date, review_by)
    values (pr.place, pr.proposer, pr.team_id, pr.title, coalesce(pr.one_line, ''), coalesce(pr.aliases, '{}'),
            pr.body, pr.section, pr.source, pr.source_date, coalesce(p_today, current_date), coalesce(p_today, current_date) + 180)
    returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  end if;

  update nyx.proposals set state = 'merged', decided_by = me, review_note = p_note, decided_at = nyx.now(),
         decided_as = case when 'owner' = any (roles) then 'owner' else 'curator' end,
         owner_notified_at = case when pr.page_id is not null and pg.owner_user is not null and pg.owner_user <> me then nyx.now() else null end
   where id = pr.id;
  insert into nyx.proposal_events (proposal_id, kind, by_user, note) values (pr.id, 'approved', me, p_note);
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'merge', pr.place, new_id, pr.id,
          pg_catalog.jsonb_build_object('self_merge', is_self, 'version', new_version));
  return pg_catalog.jsonb_build_object('page_id', new_id, 'version', new_version, 'self_merge', is_self);
end
$$;

create or replace function nyx.reject_proposal(p_id uuid, p_note text default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  roles text[];
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'only the page owner or a curator can reject this proposal' using errcode = 'NX403';
  end if;
  if p_note is null or pg_catalog.btrim(p_note) = '' then
    raise exception 'a reason is required to reject' using errcode = 'NX422';
  end if;
  -- A question that gets no answer must not hold a reviewer: a decider may reject it too.
  if pr.state not in ('open', 'changes_requested') then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.expires_at <= nyx.now() then
    raise exception 'proposal is already expired' using errcode = 'NX409', hint = 'decided';
  end if;
  roles := nyx.decide_roles(pr.place, pr.team_id, pr.page_id);
  update nyx.proposals set state = 'rejected', decided_by = me, review_note = p_note, decided_at = nyx.now(),
         decided_as = case when 'owner' = any (roles) then 'owner' else 'curator' end
   where id = pr.id;
  insert into nyx.proposal_events (proposal_id, kind, by_user, note) values (pr.id, 'rejected', me, p_note);
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'reject', pr.place, pr.page_id, pr.id, '{}');
  return pg_catalog.jsonb_build_object('proposal_id', pr.id, 'state', 'rejected');
end
$$;

create or replace function nyx.withdraw_proposal(p_id uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if pr.proposer <> me then
    raise exception 'only the proposer can withdraw this proposal' using errcode = 'NX403';
  end if;
  if pr.state not in ('open', 'changes_requested') then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.expires_at <= nyx.now() then
    raise exception 'proposal is already expired' using errcode = 'NX409', hint = 'decided';
  end if;
  update nyx.proposals set state = 'withdrawn', decided_at = nyx.now() where id = pr.id;
  insert into nyx.proposal_events (proposal_id, kind, by_user) values (pr.id, 'withdrawn', me);
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'withdraw', pr.place, pr.page_id, pr.id, '{}');
  return pg_catalog.jsonb_build_object('proposal_id', pr.id, 'state', 'withdrawn');
end
$$;

-- decide (REST): approve, ask or reject, naming the revision the decider read. approve and reject are the shared functions above.
create function nyx.decide_proposal(p_id uuid, p_decision text, p_note text, p_revision int, p_today date default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  r jsonb;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'only the page owner or a curator can decide this proposal' using errcode = 'NX403';
  end if;
  if p_decision not in ('approve', 'ask', 'reject') then
    raise exception 'decision must be approve, ask or reject' using errcode = 'NX422';
  end if;
  if p_decision = 'ask' and pr.proposer = me then
    raise exception 'you cannot ask a question on your own proposal' using errcode = 'NX422';
  end if;
  if pr.state not in ('open', 'changes_requested') or pr.expires_at <= nyx.now() or (pr.state = 'changes_requested' and p_decision <> 'reject') then
    raise exception 'proposal is no longer open' using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.revision <> p_revision then
    raise exception 'the proposal changed (revision %)', pr.revision using errcode = 'NX409', hint = 'revision';
  end if;
  if p_decision = 'ask' then
    if p_note is null or pg_catalog.btrim(p_note) = '' then
      raise exception 'a question needs words' using errcode = 'NX422';
    end if;
    update nyx.proposals set state = 'changes_requested', review_note = p_note where id = pr.id;
    insert into nyx.proposal_events (proposal_id, kind, by_user, note) values (pr.id, 'asked', me, p_note);
    insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail) values (me, 'ask', pr.place, pr.page_id, pr.id, '{}');
    return pg_catalog.jsonb_build_object('proposal_id', pr.id, 'state', 'changes_requested', 'merged', null);
  elsif p_decision = 'approve' then
    r := nyx.merge_proposal(pr.id, p_note, p_today);
    return pg_catalog.jsonb_build_object('proposal_id', pr.id, 'state', 'merged',
      'merged', pg_catalog.jsonb_build_object('page_id', r -> 'page_id', 'version', r -> 'version', 'self_approved', r -> 'self_merge'));
  else
    perform nyx.reject_proposal(pr.id, p_note);
    return pg_catalog.jsonb_build_object('proposal_id', pr.id, 'state', 'rejected', 'merged', null);
  end if;
end
$$;

-- answer (REST): the proposer replies to a question; only the fields given replace what the proposal held.
create function nyx.answer_proposal(p_id uuid, p_answer text, p_title text, p_one_line text, p_aliases text[], p_body text, p_section text,
                                    p_reason text, p_source text, p_source_date date) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  cur int;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if pr.proposer <> me then
    raise exception 'only the proposer can answer' using errcode = 'NX403';
  end if;
  if pr.state <> 'changes_requested' or pr.expires_at <= nyx.now() then
    raise exception 'proposal is not waiting for an answer' using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.page_id is not null then
    select version into cur from nyx.pages where id = pr.page_id;
    if cur is distinct from pr.base_version then
      raise exception 'the page moved while the question waited' using errcode = 'NX409', hint = 'moved';
    end if;
  end if;
  update nyx.proposals set state = 'open', revision = revision + 1, expires_at = nyx.now() + interval '7 days',
         title = coalesce(p_title, title), one_line = coalesce(p_one_line, one_line), aliases = coalesce(p_aliases, aliases),
         body = coalesce(p_body, body), section = coalesce(p_section, section), reason = coalesce(p_reason, reason),
         source = coalesce(p_source, source), source_date = coalesce(p_source_date, source_date)
   where id = pr.id;
  insert into nyx.proposal_events (proposal_id, kind, by_user, note) values (pr.id, 'answered', me, p_answer);
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail) values (me, 'answer', pr.place, pr.page_id, pr.id, '{}');
  return pg_catalog.jsonb_build_object('proposal_id', pr.id);
end
$$;

-- hand on (REST): change the asked person. The expiry does not move.
create function nyx.hand_on_proposal(p_id uuid, p_reviewer uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if not (pr.reviewer_id = me or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'only the asked person or a decider can hand this on' using errcode = 'NX403';
  end if;
  if pr.state not in ('open', 'changes_requested') or pr.expires_at <= nyx.now() then
    raise exception 'proposal is no longer open' using errcode = 'NX409', hint = 'decided';
  end if;
  if not nyx.can_decide_user(p_reviewer, pr.place, pr.team_id, pr.page_id) then
    raise exception 'that person cannot decide here' using errcode = 'NX422';
  end if;
  update nyx.proposals set reviewer_id = p_reviewer where id = pr.id;
  insert into nyx.proposal_events (proposal_id, kind, by_user) values (pr.id, 'handed_on', me);
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail) values (me, 'hand_on', pr.place, pr.page_id, pr.id, '{}');
  return pg_catalog.jsonb_build_object('proposal_id', pr.id);
end
$$;

-- resubmit (REST): a new proposal from one that asked a question, expired or was withdrawn. The old row is locked, so an original can be
-- sent again once: while its replacement is live (open or asking) any other attempt is refused, in series or in parallel.
create function nyx.resubmit_proposal(p_id uuid, p_reviewer uuid, p_title text, p_one_line text, p_aliases text[], p_body text, p_section text,
                                      p_reason text, p_source text, p_source_date date) returns uuid
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  cur int;
  nid uuid;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not (pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) and not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if pr.proposer <> me then
    raise exception 'only the proposer can send this again' using errcode = 'NX403';
  end if;
  if not (pr.state in ('changes_requested', 'withdrawn', 'expired')
          or (pr.state in ('open', 'changes_requested') and pr.expires_at <= nyx.now())) then
    raise exception 'proposal cannot be sent again from %', pr.state using errcode = 'NX409', hint = 'decided';
  end if;
  -- A replacement that ran out of time but was not swept yet is expired now, so it does not block this one.
  with x as (update nyx.proposals set state = 'expired'
              where replaces_id = pr.id and state in ('open', 'changes_requested') and expires_at <= nyx.now() returning id, expires_at)
  insert into nyx.proposal_events (proposal_id, at, kind) select id, expires_at, 'expired' from x;
  if exists (select 1 from nyx.proposals r where r.replaces_id = pr.id and r.state in ('open', 'changes_requested')) then
    raise exception 'this proposal was already sent again' using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.page_id is not null then
    select version into cur from nyx.pages where id = pr.page_id;
    if cur is distinct from pr.base_version then
      raise exception 'the page moved' using errcode = 'NX409', hint = 'moved';
    end if;
  end if;
  insert into nyx.proposals (page_id, place, team_id, base_version, title, one_line, aliases, body, section, reason, source, source_date,
                             proposer, reviewer_id, replaces_id)
  values (pr.page_id, pr.place, pr.team_id, pr.base_version, coalesce(p_title, pr.title), coalesce(p_one_line, pr.one_line),
          coalesce(p_aliases, pr.aliases), coalesce(p_body, pr.body), coalesce(p_section, pr.section), coalesce(p_reason, pr.reason),
          coalesce(p_source, pr.source), coalesce(p_source_date, pr.source_date), me, p_reviewer, pr.id)
  returning id into nid;
  if pr.state = 'changes_requested' and pr.expires_at > nyx.now() then
    update nyx.proposals set state = 'withdrawn', decided_at = nyx.now() where id = pr.id;
    insert into nyx.proposal_events (proposal_id, kind, by_user) values (pr.id, 'withdrawn', me);
  end if;
  return nid;
end
$$;
create unique index proposals_one_live_resubmit on nyx.proposals (replaces_id)
  where replaces_id is not null and state in ('open', 'changes_requested');

-- What a new proposal may carry, whoever inserts it: the clock sets created and expiry, and nothing about a decision is accepted.
-- The person asked must be able to decide here, and "sent again" must name the inserter's own earlier proposal on the same page.
-- Rows made with no signed-in person (the owner's tools, seeds) are left as given.
create function nyx.proposals_before_insert() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if nyx.me() is null then
    return new;
  end if;
  new.created_at := nyx.now();
  new.expires_at := new.created_at + interval '7 days';
  new.revision := 1;
  new.decided_at := null; new.decided_as := null; new.owner_notified_at := null; new.review_note := null; new.decided_by := null;
  if new.reviewer_id is not null and not nyx.can_decide_user(new.reviewer_id, new.place, new.team_id, new.page_id) then
    raise exception 'that person cannot decide here' using errcode = 'NX422';
  end if;
  if new.replaces_id is not null and not exists (
       select 1 from nyx.proposals o
        where o.id = new.replaces_id and o.proposer = new.proposer and o.page_id is not distinct from new.page_id
          and (o.state in ('changes_requested', 'expired', 'withdrawn') or (o.state in ('open', 'changes_requested') and o.expires_at <= nyx.now()))) then
    raise exception 'that proposal cannot be sent again' using errcode = 'NX409', hint = 'decided';
  end if;
  return new;
end
$$;
create trigger proposals_before_insert before insert on nyx.proposals
  for each row execute function nyx.proposals_before_insert();
revoke execute on function nyx.proposals_before_insert() from public;

-- The sweep: anything past expires_at while open or asking becomes expired. Reads also treat it as expired, so this only tidies up.
create function nyx.expire_proposals() returns int
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  n int;
begin
  with x as (
    update nyx.proposals set state = 'expired'
     where state in ('open', 'changes_requested') and expires_at <= nyx.now() returning id, expires_at)
  insert into nyx.proposal_events (proposal_id, at, kind) select id, expires_at, 'expired' from x;
  get diagnostics n = row_count;
  return n;
end
$$;

revoke execute on function nyx.decide_roles(text, uuid, uuid), nyx.can_decide_user(uuid, text, uuid, uuid),
  nyx.decide_proposal(uuid, text, text, int, date),
  nyx.answer_proposal(uuid, text, text, text, text[], text, text, text, text, date),
  nyx.hand_on_proposal(uuid, uuid), nyx.expire_proposals(), nyx.merge_proposal(uuid, text, date), nyx.resubmit_proposal(uuid, uuid, text, text, text[], text, text, text, text, date) from public;
grant execute on function nyx.decide_roles(text, uuid, uuid), nyx.can_decide_user(uuid, text, uuid, uuid),
  nyx.decide_proposal(uuid, text, text, int, date),
  nyx.answer_proposal(uuid, text, text, text, text[], text, text, text, text, date),
  nyx.hand_on_proposal(uuid, uuid), nyx.expire_proposals(), nyx.merge_proposal(uuid, text, date), nyx.resubmit_proposal(uuid, uuid, text, text, text[], text, text, text, text, date) to nyx_app;

-- purge_deleted (014) removes a page's proposals: now their events too.
create or replace function nyx.purge_deleted(p_before timestamptz) returns int
  language plpgsql set search_path = pg_catalog, nyx, pg_temp as $$
declare
  ids uuid[];
  idt text[];
  gone uuid[];
begin
  select coalesce(pg_catalog.array_agg(s.id), '{}') into ids from (
    select p.id from nyx.pages p
     where p.deleted_at is not null and p.deleted_at < p_before and p.status = 'archived' and p.place = 'mine' and p.page_type = 'page'
       for update of p) s;
  if pg_catalog.cardinality(ids) = 0 then return 0; end if;
  idt := array(select x::text from pg_catalog.unnest(ids) x);

  -- 017: a proposal's history goes with it (and proposals that replaced one another go together).
  delete from nyx.proposal_events where proposal_id in (select pr.id from nyx.proposals pr where pr.page_id = any (ids));
  delete from nyx.proposals where page_id = any (ids);
  delete from nyx.page_versions where page_id = any (ids);
  if pg_catalog.to_regclass('nyx.page_embeddings') is not null then
    execute 'delete from nyx.page_embeddings where page_id = any ($1)' using ids;
  end if;
  -- A saved run remembers the titles it saved: drop the purged pages from that answer.
  update nyx.runs r set result = pg_catalog.jsonb_set(r.result, '{pages}', coalesce(
      (select pg_catalog.jsonb_agg(e) from pg_catalog.jsonb_array_elements(r.result -> 'pages') e where not ((e ->> 'id') = any (idt))), '[]'::jsonb))
   where pg_catalog.jsonb_typeof(r.result -> 'pages') = 'array'
     and exists (select 1 from pg_catalog.jsonb_array_elements(r.result -> 'pages') e where (e ->> 'id') = any (idt));
  with d as (
    delete from nyx.pages where id = any (ids) and deleted_at is not null and deleted_at < p_before returning id)
  select coalesce(pg_catalog.array_agg(d.id), '{}') into gone from d;
  insert into nyx.audit_log (user_id, action, page_id, detail)
  select '00000000-0000-0000-0000-0000000000ad', 'purged', x, '{}' from pg_catalog.unnest(gone) x;
  return pg_catalog.cardinality(gone);
end
$$;
revoke execute on function nyx.purge_deleted(timestamptz) from public, nyx_app;
