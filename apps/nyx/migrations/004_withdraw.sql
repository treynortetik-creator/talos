-- Runs as nyx_owner. The proposer withdraws an open proposal; nyx_app still has no UPDATE on proposals.
create function nyx.withdraw_proposal(p_id uuid) returns jsonb
  language plpgsql security definer set search_path = pg_catalog, nyx, pg_temp as $$
declare
  me uuid := nyx.me();
  pr nyx.proposals%rowtype;
begin
  if me is null then
    raise exception 'not allowed' using errcode = 'NX403';
  end if;
  select * into pr from nyx.proposals where id = p_id for update;
  if not found or not (pr.proposer = me or nyx.can_review(pr.place, pr.team_id, pr.page_id)) then
    raise exception 'proposal not found' using errcode = 'NX404';
  end if;
  if pr.proposer <> me then
    raise exception 'only the proposer can withdraw this proposal' using errcode = 'NX403';
  end if;
  if pr.state <> 'open' then
    raise exception 'proposal is already %', pr.state using errcode = 'NX409';
  end if;
  update nyx.proposals set state = 'withdrawn', decided_at = now() where id = pr.id;
  insert into nyx.audit_log (user_id, action, place, page_id, proposal_id, detail)
  values (me, 'withdraw', pr.place, pr.page_id, pr.id, '{}');
  return pg_catalog.jsonb_build_object('proposal_id', pr.id, 'state', 'withdrawn');
end
$$;
revoke execute on function nyx.withdraw_proposal(uuid) from public;
grant execute on function nyx.withdraw_proposal(uuid) to nyx_app;
