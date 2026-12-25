-- When each thread was last used and which ones the owner put to sleep (src/core/thread-use.ts). Kept apart from core_events,
-- which holds BUFFER_DAYS only. The row with the empty id says since when the relay has known this.
create table core_thread_use (
  thread_id text primary key,
  used_at integer not null,
  asleep_seq integer
);
insert into core_thread_use (thread_id, used_at)
  select '', coalesce(min(created_at), cast(strftime('%s', 'now') as integer) * 1000) from core_events;
insert into core_thread_use (thread_id, used_at)
  select thread_id, max(created_at) from core_events
  where thread_id is not null and thread_id != '' and type in ('message', 'voice_note', 'reply', 'message.stored', 'card.create') group by thread_id;
create trigger core_thread_used after insert on core_events
  when new.thread_id is not null and new.thread_id != '' and new.type in ('message', 'voice_note', 'reply', 'message.stored', 'card.create')
begin
  insert into core_thread_use (thread_id, used_at) values (new.thread_id, new.created_at)
    on conflict (thread_id) do update set used_at = max(used_at, excluded.used_at), asleep_seq = null;
end;
