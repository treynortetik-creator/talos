create function nyx_org.active_member(org_id text, uid uuid) returns boolean
language sql stable security definer set search_path = pg_catalog as $$
  select exists(select from nyx_org.deployment d, nyx_org.members m join nyx.users u on u.id=m.user_id
                where d.org=org_id and m.user_id=uid and m.status='active' and not u.disabled)
$$;

-- A digest identifies the family that issued this bearer, including after refresh rotation.
create function nyx_org.live_grant(org_id text, uid uuid, digest bytea) returns boolean
language sql stable security definer set search_path = pg_catalog as $$
  select nyx_org.active_member(org_id, uid) and exists (
    select from nyx.oauth_refresh r join nyx.oauth_families f on f.id=r.family_id
    where r.token_hash=digest and f.user_id=uid and f.revoked_at is null)
$$;
revoke all on function nyx_org.active_member(text,uuid), nyx_org.live_grant(text,uuid,bytea) from public;
grant execute on function nyx_org.active_member(text,uuid), nyx_org.live_grant(text,uuid,bytea) to nyx_app;
