-- The role-creation block of migrations/000_roles.sql, on its own: the restore tool runs it on a server that has no Nyx roles yet.
-- A test keeps it identical to the block in 000 (test/backup.test.ts).

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'nyx_owner') then
    -- Owns every object and every SECURITY DEFINER function. Cannot log in; nobody is a member of it.
    begin
      create role nyx_owner nologin nosuperuser bypassrls;
    exception when duplicate_object or unique_violation then null; -- another database's migration won the race
    end;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'nyx_app') then
    -- The server's login role. Not superuser, not an owner, not a member of nyx_owner.
    begin
      create role nyx_app login nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
    exception when duplicate_object or unique_violation then null;
    end;
  end if;
end
$$;
