-- Runs as nyx_owner. Performance: the pages read policy called a definer function (two catalog lookups) for EVERY row, before
-- the full-text filter. Now the user's id and team list are computed once per query (InitPlans) and compared per row.
create function nyx.my_teams() returns uuid[]
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select coalesce(pg_catalog.array_agg(m.team_id), '{}'::uuid[]) from nyx.team_members m where m.user_id = nyx.me()
$$;
revoke execute on function nyx.my_teams() from public;
grant execute on function nyx.my_teams() to nyx_app;

drop policy pages_read on nyx.pages;
create policy pages_read on nyx.pages for select to nyx_app using (
  (select nyx.me()) is not null and (
    place = 'company'
    or (place = 'mine' and owner_user = (select nyx.me()))
    or (place = 'team' and team_id = any ((select nyx.my_teams())::uuid[]))));

drop policy versions_read on nyx.page_versions;
create policy versions_read on nyx.page_versions for select to nyx_app using (
  (select nyx.me()) is not null and (
    place = 'company'
    or (place = 'mine' and owner_user = (select nyx.me()))
    or (place = 'team' and team_id = any ((select nyx.my_teams())::uuid[]))));

drop policy users_read on nyx.users;
create policy users_read on nyx.users for select to nyx_app using ((select nyx.me()) is not null);
