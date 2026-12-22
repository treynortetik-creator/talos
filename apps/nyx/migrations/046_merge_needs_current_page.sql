-- A suggestion can only be approved while its page is current. This is a trigger on the proposal (not a new copy of merge_proposal), so it holds for every
-- definition of merge_proposal, and the failed approval rolls back the page write made just before it.
create function nyx.proposals_merge_needs_current_page() returns trigger
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
begin
  if new.state = 'merged' and old.state <> 'merged' and new.page_id is not null
     and not exists (select 1 from nyx.pages where id = new.page_id and status = 'current') then
    raise exception 'that page is no longer current; the suggestion cannot be approved' using errcode = 'NX409', hint = 'moved';
  end if;
  return new;
end
$$;
create trigger proposals_merge_needs_current_page before update of state on nyx.proposals
  for each row execute function nyx.proposals_merge_needs_current_page();
revoke execute on function nyx.proposals_merge_needs_current_page() from public;
