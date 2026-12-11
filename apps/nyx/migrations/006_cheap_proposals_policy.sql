-- Runs as nyx_owner. Same idea as 005 for proposals: test "I am a curator of that team" with a list computed once per query,
-- and the owner check as one set instead of a function call per row.
create function nyx.my_curator_teams() returns uuid[]
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select coalesce(pg_catalog.array_agg(m.team_id), '{}'::uuid[]) from nyx.team_members m
   where m.user_id = nyx.me() and m.curator
$$;
revoke execute on function nyx.my_curator_teams() from public;
grant execute on function nyx.my_curator_teams() to nyx_app;

drop policy proposals_read on nyx.proposals;
create policy proposals_read on nyx.proposals for select to nyx_app using (
  (select nyx.me()) is not null and (
    proposer = (select nyx.me())
    or coalesce(team_id, '00000000-0000-0000-0000-00000000c0c0'::uuid) = any ((select nyx.my_curator_teams())::uuid[])
    -- Owner branch of can_review, as a set: pages RLS already limits this subquery to pages the user can still read,
    -- so a removed member who owns a team page does not match (same rule as can_review, computed once per query).
    or page_id in (select p.id from nyx.pages p where p.owner_user = (select nyx.me()))));
