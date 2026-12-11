-- Only opaque identifiers of the current user's active grants are visible. A refresh
-- rotation preserves its old identifier, and revoking the family hides all of them.
create view nyx.active_read_grants with (security_barrier = true) as
  select r.token_hash as grant_key, f.client_id, f.resource
    from nyx.oauth_refresh r join nyx.oauth_families f on f.id = r.family_id
   where f.user_id = nyx.me() and f.revoked_at is null
     and 'pages:read' = any (pg_catalog.string_to_array(f.scope, ' '));
grant select on nyx.active_read_grants to nyx_app;
