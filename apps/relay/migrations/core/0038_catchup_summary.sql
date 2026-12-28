-- Chat summaries and unread counts only use events with a thread.
create index core_events_summary on core_events (thread_id, audience, created_at, counts_unread)
  where thread_id is not null;
-- Catch-up changes and queued reports are selected by type in sequence order.
create index core_events_type_seq on core_events (type, seq, thread_id);
