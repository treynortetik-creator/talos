-- The deployment belongs to one company, including across restarts.
create table nyx_org.deployment (
  singleton boolean primary key default true check (singleton),
  org text not null unique
);
create table nyx_org.members (
  membership uuid primary key,
  user_id uuid not null unique references nyx.users,
  issuer text not null,
  subject text not null,
  status text not null check (status in ('active','suspended','departed')),
  revision bigint not null,
  delivery jsonb not null,
  synced_at timestamptz not null default now()
);
create unique index current_subject on nyx_org.members (issuer,subject) where status <> 'departed';
create table nyx_org.events (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  operation text not null,
  membership uuid not null references nyx_org.members,
  request_id uuid unique,
  actor text not null
);
-- App login has no table grants. The callback can resolve only an active binding.
create function nyx_org.resolve(text,text,text) returns uuid language sql stable security definer
set search_path = pg_catalog as $$
  select m.user_id from nyx_org.members m join nyx.users u on u.id=m.user_id
  where exists(select from nyx_org.deployment where org=$1)
    and m.issuer=$2 and m.subject=$3 and m.status='active' and not u.disabled
$$;
revoke all on function nyx_org.resolve(text,text,text) from public;
grant execute on function nyx_org.resolve(text,text,text) to nyx_app;
