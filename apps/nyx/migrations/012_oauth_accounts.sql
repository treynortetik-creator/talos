-- Runs as nyx_owner. Sign-in for real: OAuth server state, local passwords, Google identities, MCP connection time.
-- Every table here has FORCE RLS and no policy and no grant for nyx_app: the app reaches them only through the definer functions below,
-- so it cannot read these tables. (credential_for does hand the app one person's argon2id hash at sign-in, because the app verifies the password; nothing else returns a hash.) All secrets (codes, refresh tokens, link secrets, request nonces) are stored as sha256 hashes.

create table nyx.oauth_clients (
  client_id text primary key,
  redirect_uris text[] not null check (cardinality(redirect_uris) between 1 and 5),
  client_name text not null check (length(client_name) <= 200),
  created_at timestamptz not null default now()
);

-- A pending /authorize request: 10 minutes, single use, bound to the starting browser (nonce) and to the first session that opens it.
create table nyx.oauth_requests (
  req_id text primary key check (req_id ~ '^[A-Za-z0-9_-]{20,64}$'),
  client_id text not null references nyx.oauth_clients (client_id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  state text,
  scope text not null,
  resource text not null,
  nonce_hash bytea not null,
  session_hash bytea,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '10 minutes',
  used_at timestamptz
);
create index oauth_requests_expires_idx on nyx.oauth_requests (expires_at);

create table nyx.oauth_families (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references nyx.users (id) on delete cascade,
  client_id text not null references nyx.oauth_clients (client_id) on delete cascade,
  scope text not null,
  resource text not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index oauth_families_user_idx on nyx.oauth_families (user_id);

create table nyx.oauth_codes (
  code_hash bytea primary key check (length(code_hash) = 32),
  family_id uuid not null references nyx.oauth_families (id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  expires_at timestamptz not null default now() + interval '5 minutes',
  used_at timestamptz
);

create table nyx.oauth_refresh (
  token_hash bytea primary key check (length(token_hash) = 32),
  family_id uuid not null references nyx.oauth_families (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  used_at timestamptz
);
create index oauth_refresh_family_idx on nyx.oauth_refresh (family_id);

create table nyx.mcp_connections (
  user_id uuid primary key references nyx.users (id) on delete cascade,
  since timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table nyx.credentials (
  user_id uuid primary key references nyx.users (id) on delete cascade,
  password_hash text not null,
  updated_at timestamptz not null default now()
);

create table nyx.password_links (
  secret_hash bytea primary key check (length(secret_hash) = 32),
  user_id uuid not null references nyx.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '72 hours',
  used_at timestamptz
);
create index password_links_user_idx on nyx.password_links (user_id);

create table nyx.identities (
  provider text not null,
  sub text not null,
  email text not null,
  user_id uuid not null references nyx.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (provider, sub)
);
create unique index identities_email_idx on nyx.identities (provider, email); -- one sub per address: a second sub for a bound address is never a second person

do $$
declare t text;
begin
  foreach t in array array['oauth_clients','oauth_requests','oauth_families','oauth_codes','oauth_refresh','mcp_connections','credentials','password_links','identities'] loop
    execute format('alter table nyx.%I enable row level security', t);
    execute format('alter table nyx.%I force row level security', t);
  end loop;
end $$;

-- ------------------------------------------------------------------ clients
create function nyx.oauth_client_put(p_id text, p_uris text[], p_name text) returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if (select count(*) from nyx.oauth_clients) >= 5000 then
    delete from nyx.oauth_clients c where c.created_at < pg_catalog.now() - interval '1 day'
      and not exists (select 1 from nyx.oauth_families f where f.client_id = c.client_id);
    if (select count(*) from nyx.oauth_clients) >= 5000 then raise exception 'too many clients' using errcode = 'NX429'; end if;
  end if;
  insert into nyx.oauth_clients (client_id, redirect_uris, client_name) values (p_id, p_uris, p_name);
end $$;

create function nyx.oauth_client_get(p_id text) returns table (redirect_uris text[], client_name text)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select redirect_uris, client_name from nyx.oauth_clients where client_id = p_id
$$;

-- ---------------------------------------------------------------- requests
create function nyx.oauth_request_create(p_req text, p_client text, p_redirect text, p_challenge text, p_state text, p_scope text, p_resource text, p_nonce bytea) returns void
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  delete from nyx.oauth_requests where expires_at < pg_catalog.now() - interval '1 hour';
  if (select count(*) from nyx.oauth_requests) >= 20000 then raise exception 'too many requests' using errcode = 'NX429'; end if;
  insert into nyx.oauth_requests (req_id, client_id, redirect_uri, code_challenge, state, scope, resource, nonce_hash)
    values (p_req, p_client, p_redirect, p_challenge, p_state, p_scope, p_resource, p_nonce);
end $$;

-- GET /oauth/consent: the request must be live and unused, the cookie nonce must match, and the first session to open it is recorded;
-- any other session is refused. Returns nothing for every refusal (the caller shows one page).
create function nyx.oauth_request_open(p_req text, p_nonce bytea, p_session bytea)
  returns table (client_id text, client_name text, redirect_uri text, scope text)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  update nyx.oauth_requests r set session_hash = p_session
   where r.req_id = p_req and r.session_hash is null and r.used_at is null and r.expires_at > pg_catalog.now() and r.nonce_hash = p_nonce;
  return query
    select r.client_id, c.client_name, r.redirect_uri, r.scope
      from nyx.oauth_requests r join nyx.oauth_clients c on c.client_id = r.client_id
     where r.req_id = p_req and r.used_at is null and r.expires_at > pg_catalog.now() and r.nonce_hash = p_nonce and r.session_hash = p_session;
end $$;

-- POST /oauth/consent: consumes the request once. approve also mints the code (hash given) and its family, in the same transaction.
create function nyx.oauth_request_decide(p_req text, p_nonce bytea, p_session bytea, p_user uuid, p_approve boolean, p_code_hash bytea)
  returns table (redirect_uri text, state text)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare r nyx.oauth_requests; fam uuid;
begin
  update nyx.oauth_requests q set used_at = pg_catalog.now()
   where q.req_id = p_req and q.used_at is null and q.expires_at > pg_catalog.now() and q.nonce_hash = p_nonce and q.session_hash = p_session
  returning q.* into r;
  if r.req_id is null then return; end if;
  if p_approve then
    if not exists (select 1 from nyx.users where id = p_user and not disabled) then return; end if;
    insert into nyx.oauth_families (user_id, client_id, scope, resource) values (p_user, r.client_id, r.scope, r.resource) returning id into fam;
    insert into nyx.oauth_codes (code_hash, family_id, redirect_uri, code_challenge) values (p_code_hash, fam, r.redirect_uri, r.code_challenge);
  end if;
  return query select r.redirect_uri, r.state;
end $$;

-- ------------------------------------------------------------------- codes
create function nyx.oauth_code_challenge(p_code bytea, p_client text) returns text
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select c.code_challenge from nyx.oauth_codes c join nyx.oauth_families f on f.id = c.family_id
   where c.code_hash = p_code and f.client_id = p_client
$$; -- a used or expired code still answers, so that the redeem step sees the reuse (and revokes the family) after PKCE has been checked

-- Redeems a code once and stores the first refresh token. A second use revokes the whole family (RFC 6749 4.1.2).
create function nyx.oauth_code_redeem(p_code bytea, p_client text, p_redirect text, p_refresh bytea)
  returns table (user_id uuid, scope text, resource text)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare c nyx.oauth_codes; f nyx.oauth_families;
begin
  select * into c from nyx.oauth_codes where code_hash = p_code for update;
  if c.code_hash is null then return; end if;
  select * into f from nyx.oauth_families where id = c.family_id;
  if f.client_id <> p_client then return; end if;
  if c.used_at is not null then
    update nyx.oauth_families set revoked_at = coalesce(revoked_at, pg_catalog.now()) where id = f.id;
    return;
  end if;
  if c.expires_at <= pg_catalog.now() or f.revoked_at is not null or p_redirect is null or p_redirect <> c.redirect_uri then return; end if;
  if not exists (select 1 from nyx.users u where u.id = f.user_id and not u.disabled) then return; end if;
  update nyx.oauth_codes set used_at = pg_catalog.now() where code_hash = p_code;
  insert into nyx.oauth_refresh (token_hash, family_id) values (p_refresh, f.id);
  return query select f.user_id, f.scope, f.resource;
end $$;

-- ----------------------------------------------------------------- refresh
-- Rotates a refresh token: the old one is marked used and a new one stored. A used one presented again revokes the family.
create function nyx.oauth_refresh_rotate(p_old bytea, p_client text, p_new bytea, p_scopes text[] default null, p_emails text[] default null)
  returns table (user_id uuid, scope text, resource text)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare t nyx.oauth_refresh; f nyx.oauth_families;
begin
  select * into t from nyx.oauth_refresh where token_hash = p_old for update;
  if t.token_hash is null then return; end if;
  select * into f from nyx.oauth_families where id = t.family_id;
  if f.client_id <> p_client or f.revoked_at is not null then return; end if;
  if t.used_at is not null then
    update nyx.oauth_families set revoked_at = pg_catalog.now() where id = f.id;
    return;
  end if;
  if t.expires_at <= pg_catalog.now() then return; end if;
  -- a Google-only person whose address left the allow-list is refused, and the family goes with them
  if p_emails is not null and not nyx.person_ok(f.user_id, p_emails) then
    update nyx.oauth_families set revoked_at = pg_catalog.now() where id = f.id;
    return;
  end if;
  if not exists (select 1 from nyx.users u where u.id = f.user_id and not u.disabled) then return; end if;
  -- a wider scope is refused BEFORE anything is rotated, so the client's grant survives the mistake
  if p_scopes is not null and not (p_scopes <@ pg_catalog.string_to_array(f.scope, ' ')) then raise exception 'scope cannot be widened' using errcode = 'NX422'; end if;
  update nyx.oauth_refresh set used_at = pg_catalog.now() where token_hash = p_old;
  insert into nyx.oauth_refresh (token_hash, family_id) values (p_new, f.id);
  return query select f.user_id, f.scope, f.resource;
end $$;

create function nyx.oauth_revoke(p_hash bytea, p_client text) returns void
  language sql security definer set search_path = pg_catalog, nyx, pg_temp as $$
  update nyx.oauth_families f set revoked_at = coalesce(f.revoked_at, pg_catalog.now())
   where f.client_id = p_client and f.id = (select family_id from nyx.oauth_refresh where token_hash = p_hash)
$$;

-- Disabling a person revokes every family of theirs (their access tokens die within 15 minutes; nyx.me() refuses them at once).
create function nyx.users_revoke_oauth() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if new.disabled and not old.disabled then
    update nyx.oauth_families set revoked_at = coalesce(revoked_at, pg_catalog.now()) where user_id = new.id;
  end if;
  return null;
end $$;
create trigger users_revoke_oauth after update of disabled on nyx.users for each row execute function nyx.users_revoke_oauth();

-- ------------------------------------------------------------- connections
-- Records the first successful /mcp call and the last one (written at most once a minute).
create function nyx.connection_seen(p_user uuid) returns void
  language sql security definer set search_path = pg_catalog, nyx, pg_temp as $$
  insert into nyx.mcp_connections (user_id) values (p_user)
  on conflict (user_id) do update set last_seen_at = pg_catalog.now() where nyx.mcp_connections.last_seen_at < pg_catalog.now() - interval '1 minute'
$$;

-- ---------------------------------------------------------------- accounts
create function nyx.user_display(p_id uuid) returns text
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select display_name from nyx.users where id = p_id and not disabled
$$;

-- The password hash of an enabled person with a password: one row, or none.
create function nyx.credential_for(p_handle text) returns table (user_id uuid, password_hash text)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select u.id, c.password_hash from nyx.users u join nyx.credentials c on c.user_id = u.id where u.handle = p_handle and not u.disabled
$$;

-- Uses a link once, atomically: sets the password, ends the person's sessions, returns the person. Nothing when the link is unknown, used,
-- expired, replaced or the person is disabled. Replaced links are deleted when a new one is made, so "replaced" is "unknown".
create function nyx.password_set_via_link(p_secret bytea, p_hash text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare v uuid;
begin
  update nyx.password_links l set used_at = pg_catalog.now()
    from nyx.users u
   where l.secret_hash = p_secret and l.used_at is null and l.expires_at > pg_catalog.now() and u.id = l.user_id and not u.disabled
  returning l.user_id into v;
  if v is null then return null; end if;
  insert into nyx.credentials (user_id, password_hash) values (v, p_hash)
    on conflict (user_id) do update set password_hash = excluded.password_hash, updated_at = pg_catalog.now();
  delete from nyx.sessions where user_id = v;
  update nyx.oauth_families set revoked_at = coalesce(revoked_at, pg_catalog.now()) where user_id = v; -- a reset ends every connection too
  insert into nyx.audit_log (user_id, action, detail) values (v, 'password_set', '{}');
  return v;
end $$;

-- ------------------------------------------------------------------ google
-- Is this person still allowed in? Not disabled, and (unless they also have a password) not a Google-only person whose bound address has left
-- the allow-list (p_emails, lower-cased by the caller). Used on every session lookup, every refresh and every bearer.
create function nyx.person_ok(p_user uuid, p_emails text[]) returns boolean
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select exists (select 1 from nyx.users u where u.id = p_user and not u.disabled)
     and (not exists (select 1 from nyx.identities i where i.user_id = p_user and i.provider = 'google')
          or exists (select 1 from nyx.credentials c where c.user_id = p_user)
          or exists (select 1 from nyx.identities i where i.user_id = p_user and i.provider = 'google' and i.email = any (p_emails)))
$$;

-- The start-up sweep: sessions deleted and families revoked for every Google-only person whose address is no longer listed. Counts only.
create function nyx.allowlist_sweep(p_emails text[]) returns table (sessions int, families int)
  language sql security definer set search_path = pg_catalog, nyx, pg_temp as $$
  with gone as (
    select distinct i.user_id from nyx.identities i
     where i.provider = 'google' and not (i.email = any (p_emails)) and not exists (select 1 from nyx.credentials c where c.user_id = i.user_id)),
  s as (delete from nyx.sessions where user_id in (select user_id from gone) returning 1),
  f as (update nyx.oauth_families set revoked_at = pg_catalog.now() where user_id in (select user_id from gone) and revoked_at is null returning 1)
  select (select count(*) from s)::int, (select count(*) from f)::int
$$;

create function nyx.identity_user(p_provider text, p_sub text) returns uuid
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select i.user_id from nyx.identities i join nyx.users u on u.id = i.user_id where i.provider = p_provider and i.sub = p_sub and not u.disabled
$$;

-- First allowlisted sign-in: creates the person (handle from the base, made unique) and binds the sub. Returns the person.
create function nyx.identity_create(p_provider text, p_sub text, p_email text, p_handle text, p_name text) returns uuid
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare v uuid; h text := p_handle; n int := 1;
begin
  v := nyx.identity_user(p_provider, p_sub);
  if v is not null then return v; end if;
  if exists (select 1 from nyx.identities where provider = p_provider and (sub = p_sub or email = pg_catalog.lower(p_email))) then return null; end if; -- bound to a disabled person, or the address is already bound to another sub
  if h !~ '^[a-z0-9_-]{1,40}$' then h := 'user'; end if;
  while exists (select 1 from nyx.users where handle = h) loop n := n + 1; h := left(p_handle, 36) || n::text; end loop;
  insert into nyx.users (handle, display_name) values (h, left(p_name, 200)) returning id into v;
  insert into nyx.identities (provider, sub, email, user_id) values (p_provider, p_sub, pg_catalog.lower(p_email), v);
  insert into nyx.audit_log (user_id, action, detail) values (v, 'identity_bound', jsonb_build_object('provider', p_provider));
  return v;
end $$;

revoke execute on function nyx.oauth_client_put(text, text[], text), nyx.oauth_client_get(text),
  nyx.oauth_request_create(text, text, text, text, text, text, text, bytea), nyx.oauth_request_open(text, bytea, bytea),
  nyx.oauth_request_decide(text, bytea, bytea, uuid, boolean, bytea), nyx.oauth_code_challenge(bytea, text),
  nyx.oauth_code_redeem(bytea, text, text, bytea), nyx.oauth_refresh_rotate(bytea, text, bytea, text[], text[]), nyx.oauth_revoke(bytea, text),
  nyx.users_revoke_oauth(), nyx.connection_seen(uuid), nyx.user_display(uuid), nyx.credential_for(text),
  nyx.password_set_via_link(bytea, text), nyx.identity_user(text, text), nyx.identity_create(text, text, text, text, text), nyx.person_ok(uuid, text[]), nyx.allowlist_sweep(text[]) from public;
grant execute on function nyx.oauth_client_put(text, text[], text), nyx.oauth_client_get(text),
  nyx.oauth_request_create(text, text, text, text, text, text, text, bytea), nyx.oauth_request_open(text, bytea, bytea),
  nyx.oauth_request_decide(text, bytea, bytea, uuid, boolean, bytea), nyx.oauth_code_challenge(bytea, text),
  nyx.oauth_code_redeem(bytea, text, text, bytea), nyx.oauth_refresh_rotate(bytea, text, bytea, text[], text[]), nyx.oauth_revoke(bytea, text),
  nyx.connection_seen(uuid), nyx.user_display(uuid), nyx.credential_for(text),
  nyx.password_set_via_link(bytea, text), nyx.identity_user(text, text), nyx.identity_create(text, text, text, text, text), nyx.person_ok(uuid, text[]), nyx.allowlist_sweep(text[]) to nyx_app;
