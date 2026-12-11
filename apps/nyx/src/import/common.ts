// Shared bits for the Markdown-wiki importer: the fixed vocabulary of counts, the one error type, small text helpers.
// Nothing here ever holds or prints wiki text: output is numbers under fixed keys, errors are codes.

export const COUNT_KEYS = [
  // scan
  'files_found', 'symlinks', 'hardlinks', 'special_files', 'hidden_skipped', 'dirs_skipped', 'case_duplicates', 'escaped', 'too_deep',
  // read
  'replaced', 'too_big', 'non_utf8', 'binary', 'unreadable', 'empty',
  // secrets
  'refused_secret', 'bad_name', 'path_too_long', 'text_too_big', 'secret_file_name', 'secret_private_key', 'secret_token_prefix', 'secret_connection_string',
  'secret_credential_line', 'secret_high_entropy', 'high_entropy_url', 'high_entropy_other', 'secret_card_number',
  // parse
  'fm_rejected', 'fm_kept_in_body', 'fm_description', 'fm_stale_after', 'fm_source', 'fm_source_date', 'fm_superseded', 'fm_unknown', 'fm_unknown_comment', 'fm_unknown_nested_map', 'fm_unknown_block_scalar', 'fm_unknown_list_title', 'fm_unknown_bad_date', 'fm_unknown_other',
  'fm_other_unreadable_line', 'fm_other_duplicate_key', 'fm_other_mapped_description', 'fm_other_mapped_source', 'fm_other_mapped_stale_after', 'fm_other_mapped_source_date',
  'fm_other_mapped_status', 'fm_other_colon_in_value', 'fm_other_tab', 'fm_other_no_space_after_colon', 'fm_other_wikilink', 'fm_other_flow_map', 'fm_other_special_start', 'fm_other_misc',
  'fm_kept_no_known_key', 'fm_kept_odd_key', 'fm_kept_long_unread', 'fm_description_to_body', 'fm_source_to_body', 'fm_links_to_body', 'fm_dropped_notes', 'fm_dropped_keys', 'tags_ignored', 'date_invalid', 'date_future', 'dates_from_file',
  'title_from_h1', 'title_from_file', 'title_truncated', 'aliases_dropped', 'people_project_no_alias', 'account_like',
  // links (counted per occurrence; embeds and heading-only links are not resolved)
  'links_total', 'links_by_title', 'links_by_alias', 'links_by_filename', 'links_by_path', 'links_ambiguous',
  'links_unresolved', 'links_to_refused', 'links_heading_only', 'embeds', 'link_pairs',
  'filename_aliases_added', 'filename_aliases_skipped',
  // plan and write
  'allow_entries', 'allowed_by_owner', 'list_refused_written', 'notes_importable', 'create', 'update', 'unchanged', 'left_edited', 'left_archived', 'left_foreign_wiki', 'archive_on_insert', 'archive_on_update', 'archived_not_superseded', 'gone', 'changed_since_plan', 'written', 'failed',
] as const;

export type CountKey = (typeof COUNT_KEYS)[number];
export type Counts = Record<CountKey, number>;

export const newCounts = (): Counts => Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as Counts;
export const bump = (c: Counts, k: CountKey, n = 1): void => { c[k] += n; };

/** An error that carries only a fixed code. The message IS the code, so nothing else can leak through it. */
export class ImportError extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.name = 'ImportError'; this.code = code; }
}

/** Case-insensitive, NFC, whitespace-collapsed comparison form used for titles, aliases and file names. */
export const fold = (s: string): string => s.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase().normalize('NFC');

/** Code-unit order: the same on every machine, unlike localeCompare. */
export const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The note extensions an upload may carry; a wiki folder (the CLI) still scans .md only. */
export const NOTE_EXT = /\.(md|markdown|txt)$/i;
export const stemOf = (name: string): string => name.replace(NOTE_EXT, '');
