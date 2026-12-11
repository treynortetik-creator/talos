-- Runs as nyx_owner. Is a choose-password link still usable? The same test nyx.password_set_via_link (012) makes before it uses a link: known
-- (a replaced link was deleted, so it is unknown), not used, not expired, and its person not disabled. It reads and answers only: nothing is
-- marked, counted or changed. One secret hash in, one yes or no out: it never says which of those made a link dead.
create function nyx.password_link_alive(p_secret bytea) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (select 1 from nyx.password_links l join nyx.users u on u.id = l.user_id
                  where l.secret_hash = p_secret and l.used_at is null and l.expires_at > pg_catalog.now() and not u.disabled)
$$;
revoke execute on function nyx.password_link_alive(bytea) from public;
grant execute on function nyx.password_link_alive(bytea) to nyx_app;
