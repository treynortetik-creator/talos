-- Ticks from a phone's Home Screen that the Mac has not shown back yet (src/core/widgets.ts): the newest one of each item, sealed, until
-- the Mac's next word on the list holds it. Not in core_outbox: a mark on a list is no queued message, and it does not run out.
create table core_widget_ticks (
  widget_id text not null,
  element integer not null,
  item integer not null,
  sealed blob not null,
  primary key (widget_id, element, item)
);
