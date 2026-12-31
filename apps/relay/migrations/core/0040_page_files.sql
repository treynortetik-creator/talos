-- A shared file that is not HTML: its type (null = an HTML page). And the yes a link was made on, so asking again finds that link.
alter table core_pages add column file_mime text;
alter table core_page_links add column made_for text;
