<script lang="ts">
  // A field: the label above, the helper below (bold on brick when the field is wrong, and then it says what to do instead of the hint).
  // One component for a line, a day and a block of words. Every size and color is a token (44 high targets, 48 high fields).
  let {
    id, name, label, hint = '', error = '', value = $bindable(''), type = 'text', multiline = false, autocomplete = 'off', rows = 12, list = undefined,
  }: { id: string; name: string; label: string; hint?: string; error?: string; value?: string; type?: 'text' | 'date' | 'url'; multiline?: boolean; autocomplete?: 'off' | 'url'; rows?: number; list?: string } = $props();
  const note = $derived(error || hint);
</script>

<div class="field">
  <label for={id}>{label}</label>
  {#if multiline}
    <textarea {id} {name} {rows} class="input read-face" bind:value aria-invalid={error ? 'true' : undefined} aria-describedby={note ? `${id}-note` : undefined} spellcheck="true"></textarea>
  {:else}
    <input {id} {name} {type} class="input" bind:value {autocomplete} {list} aria-invalid={error ? 'true' : undefined} aria-describedby={note ? `${id}-note` : undefined} />
  {/if}
  {#if note}<p id={`${id}-note`} class="note-line" class:wrong={!!error}>{note}</p>{/if}
</div>

<style>
  .field { display: grid; gap: var(--space-2); }
  label { font: 700 var(--t-meta)/var(--lh-meta) var(--font-app); }
  .input {
    width: 100%; min-width: 0; min-height: var(--field); padding: var(--space-3) var(--space-4); font: 400 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text);
    background: var(--surface); border: var(--hairline) solid var(--edge); border-radius: var(--corner);
  }
  textarea.input { min-height: calc(var(--field) * 5); resize: vertical; }
  /* the reading face for the words of the page itself */
  .read-face { font: 400 var(--t-text)/var(--lh-text) var(--font-read); }
  .input[aria-invalid='true'] { border-color: var(--brick); border-width: var(--stroke); }
  .note-line { font: 400 var(--t-meta)/var(--lh-meta) var(--font-app); color: var(--text-quiet); }
  .note-line.wrong { font-weight: 700; color: var(--brick); }
</style>
