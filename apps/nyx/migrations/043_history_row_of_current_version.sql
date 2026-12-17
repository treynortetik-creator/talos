-- merge_proposal and bring_back_version write provenance only for a version they made (the version moved).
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
  moved boolean := true;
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
    -- A suggestion that changes no words only moves the dates: the page stays at the same version, and that version keeps its own history row.
    moved := new_version <> pg.version;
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

  -- How this version came to be, written here by the function that wrote it (nothing is passed in by a setting).
  if moved then
  update nyx.page_versions set kind = case when pr.page_id is null then 'create' else 'merge' end, via = 'proposal',
         suggested_by = pr.proposer, approved_by = me, self_approved = (pr.proposer = me), brought_back_from = pr.brought_back_from
   where page_id = new_id and version = new_version;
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
create or replace function nyx.bring_back_version(p_id uuid, p_n int, p_base int, p_today date) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pg nyx.pages%rowtype;
  snap jsonb;
  shared boolean;
  newv int;
  s_aliases text[];
  rb date;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pg from nyx.pages where id = p_id and status = 'current' and page_type = 'page';
  if not found or not nyx.can_read(pg.place, pg.owner_user, pg.team_id) then
    raise exception 'page not found' using errcode = 'NX404';
  end if;
  shared := pg.place <> 'mine';
  if not (case when shared then pg_catalog.cardinality(nyx.decide_roles(pg.place, pg.team_id, pg.id)) > 0 else pg.owner_user = me end) then
    raise exception 'only the owner or a curator can bring a version back' using errcode = 'NX403';
  end if;
  -- The lock (as merge takes it), and everything is read again under it.
  select * into pg from nyx.pages where id = p_id for update;
  if not found or pg.status <> 'current' or pg.page_type <> 'page' or not nyx.can_read(pg.place, pg.owner_user, pg.team_id) then
    raise exception 'page not found' using errcode = 'NX404';
  end if;
  if not (case when shared then pg_catalog.cardinality(nyx.decide_roles(pg.place, pg.team_id, pg.id)) > 0 else pg.owner_user = me end) then
    raise exception 'only the owner or a curator can bring a version back' using errcode = 'NX403';
  end if;
  select v.snapshot into snap from nyx.page_versions v where v.page_id = p_id and v.version = p_n;
  if not found then
    raise exception 'version not found' using errcode = 'NX404';
  end if;
  if pg.version <> p_base then
    raise exception 'the page is now at version %', pg.version using errcode = 'NX409', hint = 'moved';
  end if;
  if p_n >= pg.version then
    raise exception 'that version is the page now' using errcode = 'NX422', hint = 'current';
  end if;
  s_aliases := coalesce((select pg_catalog.array_agg(a.x order by a.i) from pg_catalog.jsonb_array_elements_text(snap -> 'aliases') with ordinality a(x, i)), '{}');
  -- The review date comes back, unless it is already past (the caller's day): then it is a new one, 180 days on, as a check would make it.
  rb := case when (snap ->> 'review_by')::date < p_today then p_today + 180 else (snap ->> 'review_by')::date end;
  if (snap ->> 'title') is not distinct from pg.title and (snap ->> 'one_line') is not distinct from pg.one_line
     and s_aliases is not distinct from pg.aliases and (snap ->> 'body') is not distinct from pg.body
     and (snap ->> 'section') is not distinct from pg.section and (snap ->> 'source') is not distinct from pg.source
     and (snap ->> 'link') is not distinct from pg.link and (snap ->> 'source_date')::date is not distinct from pg.source_date then
    raise exception 'that version says what the page says now' using errcode = 'NX422', hint = 'same';
  end if;

  update nyx.pages set
    title = snap ->> 'title', one_line = snap ->> 'one_line', aliases = s_aliases, body = snap ->> 'body', section = snap ->> 'section',
    source = snap ->> 'source', link = snap ->> 'link', source_date = (snap ->> 'source_date')::date, review_by = rb,
    checked_date = p_today
   where id = pg.id
   returning version into newv;
  -- Only dates moved: no new version was made, and the current version keeps its own history row.
  if newv = pg.version then
    raise exception 'that version says what the page says now' using errcode = 'NX422', hint = 'same';
  end if;
  -- How this version came to be, written here by the function that wrote it. A shared page is written directly by its owner or a curator: they are both
  -- the suggester and the approver, self-approved. The owner is told the way an approval by someone else tells them (owner_notified_at, as merge_proposal sets it).
  update nyx.page_versions set kind = 'bring_back', via = 'web', brought_back_from = p_n,
         suggested_by = case when shared then me end, approved_by = case when shared then me end, self_approved = shared,
         owner_notified_at = case when shared and pg.owner_user is not null and pg.owner_user <> me then pg_catalog.now() end
   where page_id = pg.id and version = newv;
  insert into nyx.audit_log (user_id, action, place, page_id, detail)
  values (me, 'bring_back_version', pg.place, pg.id,
          pg_catalog.jsonb_build_object('version', newv, 'from', p_n, 'self_merge', shared));
  return pg_catalog.jsonb_build_object('version', newv);
end
$$;
