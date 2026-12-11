-- Runs as nyx_owner. Proposals carry a source link and a review_by date (API.md 11): approve writes them to the page.
-- A copy of a proposal that was approved shuts the original: it cannot be sent again (it would make a new page twice).
alter table nyx.proposals add column source_link text;
-- An explicit "link": null on a change: the page's link is cleared. Without it, a null source_link means the page keeps its link.
alter table nyx.proposals add column clear_link boolean not null default false;
alter table nyx.proposals add column review_by date;

-- A family is a proposal's first ancestor and everything sent again from it, however deep. Nobody outside the definer functions needs these.
create function nyx.family_root(p_id uuid) returns uuid
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  with recursive up as (
    select id, replaces_id from nyx.proposals where id = p_id
    union
    select p.id, p.replaces_id from nyx.proposals p join up on p.id = up.replaces_id)
  select id from up where replaces_id is null
$$;
create function nyx.family_members(p_id uuid) returns setof uuid
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  with recursive down as (
    select nyx.family_root(p_id) as id
    union
    select p.id from nyx.proposals p join down d on p.replaces_id = d.id)
  select id from down where id is not null
$$;
-- Is any proposal in the family approved?
create function nyx.family_merged(p_id uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (select 1 from nyx.proposals p where p.state = 'merged' and p.id in (select nyx.family_members(p_id)))
$$;
-- Is any proposal in the family, other than p_except, open or asking and not past its time?
create function nyx.family_live(p_id uuid, p_except uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (select 1 from nyx.proposals p where p.state in ('open', 'changes_requested') and p.expires_at > nyx.now()
                    and p.id is distinct from p_except and p.id in (select nyx.family_members(p_id)))
$$;
revoke execute on function nyx.family_root(uuid), nyx.family_members(uuid), nyx.family_merged(uuid), nyx.family_live(uuid, uuid) from public, nyx_app;

-- Lock order, everywhere: the family's first proposal, then the proposal. decide_proposal (web approve, ask, reject) joins merge_proposal and
-- resubmit_proposal in that. answer, hand on, withdraw and reject (MCP) lock only their own row and never ask for another, so they cannot
-- be part of a circle. The sweep skips rows that are locked: they are tidied by the next sweep (reads already treat them as expired).
create or replace function nyx.decide_proposal(p_id uuid, p_decision text, p_note text, p_revision int, p_today date default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  r jsonb;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  -- Every path that can approve or send a proposal again takes the family's first proposal before the proposal itself (merge_proposal and
  -- resubmit_proposal do the same). One order everywhere, so a web approve and an MCP merge or a resubmit never wait on each other in a circle.
  perform 1 from nyx.proposals where id = nyx.family_root(p_id) for update;
  select * into pr from nyx.proposals where id = p_id for update;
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


create or replace function nyx.expire_proposals() returns int
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  n int;
begin
  with due as (
    select id from nyx.proposals
     where state in ('open', 'changes_requested') and expires_at <= nyx.now() order by id for update skip locked),
  x as (
    update nyx.proposals p set state = 'expired' from due where p.id = due.id returning p.id, p.expires_at)
  insert into nyx.proposal_events (proposal_id, at, kind) select id, expires_at, 'expired' from x;
  get diagnostics n = row_count;
  return n;
end
$$;

-- What a link on a proposal may be, however it gets in or is updated (answer): https, a host with no user name, one line, at most 2,000 characters.
alter table nyx.proposals add constraint proposals_source_link_check
  check (source_link is null or (source_link ~ '^https://[^[:space:][:cntrl:]\\@/?#‪-‮⁦-⁩]+([/?#][^[:space:][:cntrl:]\\‪-‮⁦-⁩]*)?$' and pg_catalog.length(source_link) <= 2000));
alter table nyx.proposals add constraint proposals_clear_link_check check (not (clear_link and source_link is not null));

-- approve (shared by MCP and REST): link and review_by go to the page. review_by is the given date, or the approver's day + 180 (approval is a check).
-- The page's link becomes the proposal's; a change that names no link keeps the page's, and only clear_link removes it.
create or replace function nyx.merge_proposal(p_id uuid, p_note text default null, p_today date default null) returns jsonb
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
  select * into pr from nyx.proposals where id = p_id;
  if not found or not ((pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  -- The family's first proposal is locked before this one (the same order resubmit uses), so two approvals or sendings in one family run in turn.
  perform 1 from nyx.proposals where id = nyx.family_root(p_id) for update;
  select * into pr from nyx.proposals where id = p_id for update;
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
  -- A copy of this proposal, or of one it came from, was approved already: a second approval would make the page twice.
  if nyx.family_merged(pr.id) then
    raise exception 'a copy of this proposal was already approved' using errcode = 'NX409', hint = 'merged_copy';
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
      link = case when pr.source_link is not null then pr.source_link when pr.clear_link then null else link end,
      checked_date = coalesce(p_today, current_date),
      review_by = coalesce(pr.review_by, coalesce(p_today, current_date) + 180)
     where id = pg.id
     returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  else
    insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, section, source, link, source_date,
                           checked_date, review_by)
    values (pr.place, pr.proposer, pr.team_id, pr.title, coalesce(pr.one_line, ''), coalesce(pr.aliases, '{}'),
            pr.body, pr.section, pr.source, pr.source_link, pr.source_date, coalesce(p_today, current_date),
            coalesce(pr.review_by, coalesce(p_today, current_date) + 180))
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


-- answer and resubmit take the link of a new source text.
drop function nyx.answer_proposal(uuid, text, text, text, text[], text, text, text, text, date);
create function nyx.answer_proposal(p_id uuid, p_answer text, p_title text, p_one_line text, p_aliases text[], p_body text, p_section text,
                                    p_reason text, p_source text, p_source_date date, p_source_link text default null, p_clear_link boolean default false) returns jsonb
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
         source_link = case when p_source is not null and p_source_link is not null then p_source_link when p_source is not null and p_clear_link then null else source_link end,
         clear_link = case when p_source is not null and p_source_link is not null then false when p_source is not null and p_clear_link then true else clear_link end,
         source = coalesce(p_source, source), source_date = coalesce(p_source_date, source_date)
   where id = pr.id;
  insert into nyx.proposal_events (proposal_id, kind, by_user, note) values (pr.id, 'answered', me, p_answer);
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail) values (me, 'answer', pr.place, pr.page_id, pr.id, '{}');
  return pg_catalog.jsonb_build_object('proposal_id', pr.id);
end
$$;


drop function nyx.resubmit_proposal(uuid, uuid, text, text, text[], text, text, text, text, date);
create function nyx.resubmit_proposal(p_id uuid, p_reviewer uuid, p_title text, p_one_line text, p_aliases text[], p_body text, p_section text,
                                      p_reason text, p_source text, p_source_date date, p_source_link text default null, p_clear_link boolean default false) returns uuid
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
  select * into pr from nyx.proposals where id = p_id;
  if not found or not (pr.proposer = me and nyx.proposer_has_place(pr.place, pr.team_id)) and not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  perform 1 from nyx.proposals where id = nyx.family_root(p_id) for update;
  select * into pr from nyx.proposals where id = p_id for update;
  if pr.proposer <> me then
    raise exception 'only the proposer can send this again' using errcode = 'NX403';
  end if;
  if not (pr.state in ('changes_requested', 'withdrawn', 'expired')
          or (pr.state in ('open', 'changes_requested') and pr.expires_at <= nyx.now())) then
    raise exception 'proposal cannot be sent again from %', pr.state using errcode = 'NX409', hint = 'decided';
  end if;
  -- A copy of this proposal (or of one it came from, or of a copy of it) was approved: sending it again would make the page twice.
  if nyx.family_merged(pr.id) then
    raise exception 'a copy of this proposal was already approved' using errcode = 'NX409', hint = 'merged_copy';
  end if;
  -- A member of the family that ran out of time but was not swept yet is expired now, so it does not block this one.
  with x as (update nyx.proposals set state = 'expired'
              where id in (select nyx.family_members(pr.id)) and id <> pr.id and state in ('open', 'changes_requested') and expires_at <= nyx.now() returning id, expires_at)
  insert into nyx.proposal_events (proposal_id, at, kind) select id, expires_at, 'expired' from x;
  -- Any other live member of the family (a copy, a copy of a copy, a sibling) shuts this: two live ones could both be approved.
  if nyx.family_live(pr.id, pr.id) then
    raise exception 'this proposal was already sent again' using errcode = 'NX409', hint = 'decided';
  end if;
  if pr.page_id is not null then
    select version into cur from nyx.pages where id = pr.page_id;
    if cur is distinct from pr.base_version then
      raise exception 'the page moved' using errcode = 'NX409', hint = 'moved';
    end if;
  end if;
  insert into nyx.proposals (page_id, place, team_id, base_version, title, one_line, aliases, body, section, reason, source, source_link, clear_link, source_date, review_by,
                             proposer, reviewer_id, replaces_id)
  values (pr.page_id, pr.place, pr.team_id, pr.base_version, coalesce(p_title, pr.title), coalesce(p_one_line, pr.one_line),
          coalesce(p_aliases, pr.aliases), coalesce(p_body, pr.body), coalesce(p_section, pr.section), coalesce(p_reason, pr.reason),
          coalesce(p_source, pr.source),
          case when p_source is not null and p_source_link is not null then p_source_link when p_source is not null and p_clear_link then null else pr.source_link end,
          case when p_source is not null and p_source_link is not null then false when p_source is not null and p_clear_link then true else pr.clear_link end,
          coalesce(p_source_date, pr.source_date), pr.review_by,
          me, p_reviewer, pr.id)
  returning id into nid;
  if pr.state = 'changes_requested' and pr.expires_at > nyx.now() then
    update nyx.proposals set state = 'withdrawn', decided_at = nyx.now() where id = pr.id;
    insert into nyx.proposal_events (proposal_id, kind, by_user) values (pr.id, 'withdrawn', me);
  end if;
  return nid;
end
$$;

-- The insert trigger (017) now also bounds review_by (2000 to 2999) and applies the family rules; the link is checked by the table constraint above.
create or replace function nyx.proposals_before_insert() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if nyx.me() is null then
    return new;
  end if;
  new.created_at := nyx.now();
  new.expires_at := new.created_at + interval '7 days';
  if new.review_by is not null and (new.review_by < date '2000-01-01' or new.review_by > date '2999-12-31') then
    raise exception 'review_by must be between the years 2000 and 2999' using errcode = 'NX422';
  end if;
  new.revision := 1;
  new.decided_at := null; new.decided_as := null; new.owner_notified_at := null; new.review_note := null; new.decided_by := null;
  if new.reviewer_id is not null and not nyx.can_decide_user(new.reviewer_id, new.place, new.team_id, new.page_id) then
    raise exception 'that person cannot decide here' using errcode = 'NX422';
  end if;
  if new.replaces_id is not null and not exists (
       select 1 from nyx.proposals o
        where o.id = new.replaces_id and o.proposer = new.proposer and o.page_id is not distinct from new.page_id
          and (o.state in ('changes_requested', 'expired', 'withdrawn') or (o.state in ('open', 'changes_requested') and o.expires_at <= nyx.now()))
          and not nyx.family_merged(o.id) and not nyx.family_live(o.id, o.id)) then
    raise exception 'that proposal cannot be sent again' using errcode = 'NX409', hint = 'decided';
  end if;
  return new;
end
$$;

revoke execute on function nyx.answer_proposal(uuid, text, text, text, text[], text, text, text, text, date, text, boolean),
  nyx.resubmit_proposal(uuid, uuid, text, text, text[], text, text, text, text, date, text, boolean) from public;
grant execute on function nyx.answer_proposal(uuid, text, text, text, text[], text, text, text, text, date, text, boolean),
  nyx.resubmit_proposal(uuid, uuid, text, text, text[], text, text, text, text, date, text, boolean) to nyx_app;
