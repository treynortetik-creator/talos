-- Runs as nyx_owner. nyx.setup_connection (015) counted any unrevoked family as a live connection, but oauth_request_decide (012) inserts the family when
-- Approve is pressed, before Claude has redeemed the code. A family is live only when it carries the full 'nyx' scope (not a read-only 'pages:read' grant)
-- and holds a refresh token that has not been used up and has not expired. Same signature, so the grants of 015 stay.
create or replace function nyx.setup_connection(p_resource text) returns table (connected boolean, since timestamptz, last_seen_at timestamptz)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (select 1 from nyx.oauth_families f
                  where f.user_id = nyx.me() and f.revoked_at is null and f.resource = p_resource
                    and 'nyx' = any (pg_catalog.string_to_array(f.scope, ' '))
                    and exists (select 1 from nyx.oauth_refresh t where t.family_id = f.id and t.used_at is null and t.expires_at > pg_catalog.now())),
         (select m.since from nyx.mcp_connections m where m.user_id = nyx.me()),
         (select m.last_seen_at from nyx.mcp_connections m where m.user_id = nyx.me())
   where nyx.me() is not null
$$;
