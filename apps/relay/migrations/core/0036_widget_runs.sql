-- The next schedules as the Mac last told them (src/core/widgets.ts), for Today on a phone's Home Screen: times and names, sealed.
create table core_widget_runs (
  id integer primary key check (id = 1),
  sealed blob not null
);
