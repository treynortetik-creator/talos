-- Runs as nyx_owner.

-- B2: the owner branch of can_review must also require that the owner can still read the page (removed members lose it).
create or replace function nyx.can_review(p_place text, p_team uuid, p_page uuid) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select nyx.me() is not null and (
    (p_page is not null and exists (select 1 from nyx.pages p
                                     where p.id = p_page and p.owner_user = nyx.me()
                                       and nyx.can_read(p.place, p.owner_user, p.team_id)))
    or nyx.is_curator(case when p_place = 'company' then '00000000-0000-0000-0000-00000000c0c0'::uuid else p_team end))
$$;

-- S1: self_merge means "the merger proposed it".
create or replace function nyx.merge_proposal(p_id uuid, p_note text default null) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
  pg nyx.pages%rowtype;
  new_id uuid;
  new_version int;
  is_self boolean;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not (pr.proposer = me or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if not nyx.can_review(pr.place, pr.team_id, pr.page_id) then
    raise exception 'only the page owner or a curator can merge this proposal' using errcode = 'NX403';
  end if;
  if pr.state <> 'open' then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409';
  end if;

  if pr.page_id is not null then
    select * into pg from nyx.pages where id = pr.page_id for update;
    if pg.version <> pr.base_version then
      raise exception 'stale proposal: written against version %, the page is now at version %; propose again',
        pr.base_version, pg.version using errcode = 'NX409';
    end if;
    update nyx.pages set
      title = coalesce(pr.title, title),
      one_line = coalesce(pr.one_line, one_line),
      aliases = coalesce(pr.aliases, aliases),
      body = coalesce(pr.body, body),
      source = pr.source,
      source_date = pr.source_date,
      checked_date = current_date,
      review_by = current_date + 180
     where id = pg.id
     returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  else
    insert into nyx.pages (place, owner_user, team_id, title, one_line, aliases, body, source, source_date,
                           checked_date, review_by)
    values (pr.place, pr.proposer, pr.team_id, pr.title, coalesce(pr.one_line, ''), coalesce(pr.aliases, '{}'),
            pr.body, pr.source, pr.source_date, current_date, current_date + 180)
    returning id, version into new_id, new_version;
    is_self := pr.proposer = me;
  end if;

  update nyx.proposals set state = 'merged', reviewer = me, review_note = p_note, decided_at = now()
   where id = pr.id;
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'merge', pr.place, new_id, pr.id,
          pg_catalog.jsonb_build_object('self_merge', is_self, 'version', new_version));
  return pg_catalog.jsonb_build_object('page_id', new_id, 'version', new_version, 'self_merge', is_self);
end
$$;


-- B1: pg_temp must be listed (last) on every definer function, or it is searched FIRST and its types can be shadowed.
do $$
declare f record;
begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'nyx'::regnamespace and (p.prosecdef or p.proname = 'pages_before_update') loop
    execute format('alter function %s set search_path = pg_catalog, nyx, pg_temp', f.sig);
  end loop;
end
$$;
