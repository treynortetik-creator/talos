-- An attachment copy can outlive the media buffer while shared.
alter table core_pages add column source_media text;
create unique index core_page_source on core_pages(source_media) where source_media is not null;

create table core_page_links (
  page_id text primary key references core_pages(page_id) on delete cascade,
  hash text not null,
  title text not null,
  token_hash text not null unique,
  sealed_token blob not null,
  shared_at integer not null,
  expires_at integer,
  foreign key (page_id, hash) references core_page_versions(page_id, hash) on delete cascade
);
