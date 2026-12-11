<script module lang="ts">
  // The one live region has one "Copied" at a time: the button that said it is the one that takes it back.
  let owner: symbol | null = null;
</script>

<script lang="ts">
  // The one copy component, for every copy button. It copies the lines exactly as given (joined with a new line, none at the end), says "Copied" for
  // 3 seconds in the button and in the one live region (ui.status), and when copying fails it never says "Copied": it shows the text, selected,
  // so the person can copy it by hand. With `showText` off only the button is drawn (the brief button); a failed copy then shows the text too.
  // The clipboard is asked in the tap itself, before anything is awaited (Safari lets a copy happen only there).
  import { tick } from 'svelte';
  import { COPIED_MS, copyLines, copyToClipboard } from '#lib/copy.ts';
  import { ui } from '#lib/ui.svelte.ts';
  import { W } from '#lib/words.ts';

  type Props = {
    lines: readonly string[];
    label: string;
    /** What is copied, said to a screen reader after the label ("Copy" + "the address"). */
    name?: string;
    showText?: boolean;
    kind?: 'plain' | 'main' | 'link';
    disabled?: boolean;
    /** Called at the tap, whether or not the clipboard takes it (the person has tried). */
    oncopy?: () => void;
  };
  let { lines, label, name = '', showText = true, kind = 'plain', disabled = false, oncopy }: Props = $props();

  let copied = $state(false);
  let revealed = $state(false);
  let textEl: HTMLElement | undefined = $state();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const text = $derived(copyLines(lines));
  const shown = $derived(showText || revealed);

  const me = Symbol('copy');
  function stop(): void {
    clearTimeout(timer);
    timer = undefined;
    if (owner === me) {
      owner = null;
      if (ui.status === W.copied) ui.status = '';
    }
  }
  $effect(() => stop); // (only in the browser) the words and the timer go with the button

  function copy(): void {
    oncopy?.();
    const done = copyToClipboard(text, navigator.clipboard);
    void done.then(async (ok) => {
      stop();
      if (ok) {
        copied = true;
        owner = me;
        ui.status = W.copied;
        timer = setTimeout(() => {
          copied = false;
          stop();
        }, COPIED_MS);
        return;
      }
      copied = false;
      revealed = true;
      await tick();
      if (!textEl) return;
      const range = document.createRange();
      range.selectNodeContents(textEl);
      const sel = getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
  }
</script>

<div class="copy" class:withtext={shown}>
  {#if shown}<pre class="lines" bind:this={textEl}>{text}</pre>{/if}
  <button type="button" class={kind === 'link' ? 'textlink' : kind === 'main' ? 'btn btn-main' : 'btn'} {disabled} onclick={copy}>{copied ? W.copied : label}{#if name && !copied}<span class="sr-only"> {name}</span>{/if}</button>
</div>

<style>
  .copy.withtext { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-3) var(--space-4); align-items: start; background: var(--sunk); border: var(--hairline) solid var(--line); border-radius: var(--corner); padding: var(--space-3) var(--space-4); }
  button.textlink { min-width: var(--target); justify-content: center; }
  .lines { margin: 0; align-self: center; white-space: pre-wrap; overflow-wrap: anywhere; font: 700 var(--t-app)/var(--lh-app) var(--font-app); color: var(--text); }
  @media (max-width: 699.98px) {
    .copy.withtext { grid-template-columns: minmax(0, 1fr); }
    .btn { width: 100%; }
  }
</style>
