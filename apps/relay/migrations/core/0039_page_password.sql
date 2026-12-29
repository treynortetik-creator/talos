alter table core_page_links add column password_hash blob;
alter table core_page_links add column tries text not null default '[]';
