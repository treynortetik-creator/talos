-- Unread counts on each push. The index also holds the rowid (seq).
create index core_events_unread on core_events (thread_id)
  where counts_unread = 1 and thread_id is not null;

-- The two short lists on reconnect. Ordinary delivered and seen receipts need no index entry.
create index core_message_meta_waiting on core_message_meta (receipt, updated_at)
  where receipt in ('waiting', 'not_delivered');
