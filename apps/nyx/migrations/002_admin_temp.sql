-- Runs as the admin (needs to change database privileges).
-- Without TEMP, nyx_app cannot create objects in pg_temp at all. (The definer functions also list pg_temp last, so this is
-- defence in depth, not the only barrier.) Nothing in nyx uses temporary tables.
do $$
begin
  execute format('revoke temp on database %I from public', current_database());
  execute format('revoke temp on database %I from nyx_app', current_database());
end
$$;
