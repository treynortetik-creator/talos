-- Runs as nyx_owner. GET /api/graph writes one audit row per call (action 'graph', counts only, no page id, no title).
-- (031 belongs to the imports; their 'import' audit rows are written by a definer function, so the app policy does not list that action.
-- Anything that re-creates this policy later must start from this list.)
-- The audit policy from 030 lists the actions the app may write, so 'graph' is added to that list. Nothing else about the policy changes.
drop policy audit_insert on nyx.audit_log;
create policy audit_insert on nyx.audit_log for insert to nyx_app
  with check (
    user_id = nyx.me()
    and action in ('read', 'search', 'create', 'delete', 'restore', 'bring_back', 'propose', 'graph')
    and (page_id is null or exists (select 1 from nyx.pages p where p.id = audit_log.page_id))
    and (proposal_id is null or exists (select 1 from nyx.proposals q where q.id = audit_log.proposal_id)));
