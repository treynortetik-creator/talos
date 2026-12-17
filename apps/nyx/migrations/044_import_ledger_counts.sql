-- Runs as nyx_owner. The ledger (nyx.import_pages) is readable only through functions. A commit's result needs to know how many pages an earlier, interrupted
-- run of the SAME import already wrote, so it does not count another import's or an edit's work as its own (issue 1913). This answers counts, per kind, for
-- one of the caller's own imports and nothing else.
create function nyx.import_ledger_counts(p_import uuid) returns table (kind text, n int)
  language sql stable security definer set search_path = pg_catalog, nyx, pg_temp as $$
  select ip.kind, pg_catalog.count(*)::int from nyx.import_pages ip join nyx.imports i on i.id = ip.import_id
   where ip.import_id = p_import and i.user_id = nyx.me() group by ip.kind
$$;
revoke all on function nyx.import_ledger_counts(uuid) from public;
grant execute on function nyx.import_ledger_counts(uuid) to nyx_app;
