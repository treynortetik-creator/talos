-- Runs as nyx_owner. PATCH /api/items/:id: tick or untick one of the caller's own open items.
-- The app role can only read open_items (own rows); this is the one write, and it only touches the caller's rows.
create function nyx.set_item_done(p_id uuid, p_done boolean) returns table (id uuid, text text, due_date date, source_kind text, link text, done_at timestamptz)
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
begin
  if me is null then
    return;
  end if;
  return query
    update nyx.open_items i
       set done_at = case when p_done then coalesce(i.done_at, pg_catalog.now()) else null end
     where i.id = p_id and i.owner_user = me
    returning i.id, i.text, i.due_date, i.source_kind, i.link, i.done_at;
end
$$;
revoke execute on function nyx.set_item_done(uuid, boolean) from public;
grant execute on function nyx.set_item_done(uuid, boolean) to nyx_app;
