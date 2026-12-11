<script lang="ts">
  // Step 1: where the notes go, what to bring, and the upload (one XHR with progress). Works with scripts off too: a plain form post to /import/upload.
  import { onDestroy, onMount, tick } from 'svelte';
  import { enhance } from '$app/forms';
  import { goto, invalidateAll } from '$app/navigation';
  import { checkPicked, placeValue } from '#lib/import.ts';
  import { startUpload, type Upload } from '#lib/import-upload.ts';
  import { formatDayTime } from '#lib/dates.ts';
  import { leaveSignedOut } from '#lib/ui.svelte.ts';
  import type { ImportErrorCode } from '#lib/words-import.ts';
  import type { ImportPlace, ImportRun } from '#lib/server/types-import.ts';
  import { W } from '#lib/words.ts';
  import StepsLine from '../StepsLine.svelte';
  import { focusHeading } from './focus.ts';

  let { data, form }: { data: { places: ImportPlace[]; waiting: ImportRun[]; waitingFailed: boolean; recent: ImportRun[]; now: string; error: ImportErrorCode | null; cancelled: boolean; zone: string }; form: { screen?: string } | null } = $props();
  const w = W.import;
  const u = w.upload;

  let mounted = $state(false);
  let sel = $state(0); // which place (the radio), by its position in the core's list
  let zipFile = $state.raw<File | null>(null);
  let folderFiles = $state.raw<File[]>([]);
  let phase = $state<'idle' | 'sending' | 'checking'>('idle');
  let loaded = $state(0);
  let total = $state(0);
  let said = $state('');
  let code = $state<ImportErrorCode | null>(null);
  let upload: Upload | null = null;
  let stopButton = $state<HTMLButtonElement | null>(null);
  let alertBox = $state<HTMLDivElement | null>(null);
  // five imports are open: the core would refuse another, so it is not sent
  const full = $derived(data.waiting.length >= 5);
  let zipInput = $state<HTMLInputElement | null>(null);
  let folderInput = $state<HTMLInputElement | null>(null);

  // the address's own `?error=` (a plain form post that was refused) is the first line; a later one of ours replaces it
  const shown = $derived(code ?? data.error);
  const zones = $derived(data.zone);

  onMount(() => {
    mounted = true;
    focusHeading();
  });
  // leaving this screen ends the upload: its end must never pull the person back from where they went
  onDestroy(() => upload?.stop());

  const folderName = (): string => (folderFiles[0] as (File & { webkitRelativePath?: string }) | undefined)?.webkitRelativePath?.split('/')[0] ?? '';
  function pickZip(files: FileList | null): void {
    zipFile = files?.[0] ?? null;
    if (zipFile && folderInput) folderInput.value = '';
    if (zipFile) folderFiles = [];
    code = null;
  }
  function pickFolder(files: FileList | null): void {
    folderFiles = files ? [...files] : [];
    if (folderFiles.length && zipInput) zipInput.value = '';
    if (folderFiles.length) zipFile = null;
    code = null;
  }

  async function submit(e: SubmitEvent): Promise<void> {
    e.preventDefault();
    const picked = zipFile ? [zipFile] : folderFiles;
    // refused here, with no request: nothing chosen, over 200 MB, over 5,000 files
    const bad = checkPicked(picked);
    if (bad) {
      code = bad;
      return;
    }
    code = null;
    loaded = 0;
    total = picked.reduce((n, f) => n + f.size, 0);
    said = '';
    phase = 'sending';
    void tick().then(() => stopButton?.focus());
    upload = startUpload(
      { place: placeValue(data.places[sel] ?? data.places[0]!), zip: zipFile, files: folderFiles },
      {
        onProgress: (l, t) => {
          loaded = l;
          total = t;
        },
        onStep: (p) => (said = u.announce(p)),
        onSent: () => {
          phase = 'checking';
          said = u.checking;
        },
      },
    );
    const end = await upload.done;
    upload = null;
    if (end.ok) {
      await goto(`/import/${end.id}`);
      return;
    }
    phase = 'idle';
    if (end.code === 'signed_out') return leaveSignedOut();
    // five are open: the list is read again before the line says so, so the line has the imports it speaks of beside it
    if (end.code === 'too_many_imports') await invalidateAll();
    code = end.code;
    await tick();
    alertBox?.focus();
  }

  // [Cancel] on a waiting import: a plain form post; with scripts, the page's data is read again.
  const when = (r: ImportRun): string => formatDayTime(r.createdAt, zones);
  // a done import: when it came in, and Undo while the core says it can still be undone (the question and the answer are the ones of the done screen)
  const doneAt = (r: ImportRun): string => formatDayTime(r.committedAt ?? r.createdAt, zones);
  const canUndo = (r: ImportRun): boolean => r.undoUntil !== null && Date.parse(r.undoUntil) > Date.parse(data.now) && r.undoneAt === null && r.undo === null;
  const finishing = (r: ImportRun): boolean => r.undo !== null && !r.undo.finished && r.undoneAt === null;
</script>

<svelte:head><title>{w.titles.choose}{W.titleSuffix}</title></svelte:head>

<div class="screen">
  <h1 id="import-h" class="title" tabindex="-1">{w.titles.choose}</h1>
  <StepsLine step={1} steps={w.steps} label={w.stepsLabel} doneWord={w.stepDone} />

  {#if data.cancelled || form?.screen === 'cancelled'}
    <div class="note note-blue" role="status"><p>{w.waiting.cancelled}</p></div>
  {/if}
  {#if form?.screen === 'failed'}
    <div class="note note-brick" role="alert"><p>{w.waiting.cancelFailed}</p></div>
  {/if}
  {#if shown}
    <div class="note note-brick" role="alert" tabindex="-1" bind:this={alertBox}>
      <p>{u.errorOf(shown)}{#if shown === 'too_many_imports' && data.waiting.length}{' '}<a class="textlink textlink-brick" href="#waiting">{w.waiting.seeList}</a>{/if}</p>
    </div>
  {/if}

  {#if full && !shown}
    <div class="note note-brick" role="status"><p>{u.errorOf('too_many_imports')} <a class="textlink textlink-brick" href="#waiting">{w.waiting.seeList}</a></p></div>
  {/if}

  <form method="POST" action="/import/upload" enctype="multipart/form-data" onsubmit={submit} class="panel pick">
    {#if data.places.length > 1}
      <fieldset class="where" disabled={phase !== 'idle'}>
        <legend class="section">{w.choose.where}</legend>
        {#each data.places as p, i (i)}
          <label class="choice">
            <input type="radio" name="place" value={placeValue(p)} checked={i === sel} onchange={() => (sel = i)} />
            <span>{p.name}</span>{#if p.kind !== 'mine'}<span class="meta">{W.placeName(p.kind)}</span>{/if}
          </label>
        {/each}
      </fieldset>
    {:else}
      <input type="hidden" name="place" value={placeValue(data.places[0]!)} />
      <p class="read">{w.choose.whereOne(data.places[0]!.name)}</p>
    {/if}

    <h2 class="section what">{w.choose.what}</h2>
    {#if phase === 'idle'}
      <div class="buttons">
        <label class="btn pickbtn">
          {w.choose.zip}
          <input bind:this={zipInput} class="file sr-only" type="file" name="zip" accept=".zip,application/zip" onchange={(e) => pickZip(e.currentTarget.files)} />
        </label>
        <!-- A folder can be chosen where there is a mouse (a phone cannot), and only with scripts: a form post with an empty second file part is not one the core takes. -->
        {#if mounted}
          <label class="btn pickbtn folder">
            {w.choose.folder}
            <input bind:this={folderInput} class="file sr-only" type="file" name="files" webkitdirectory multiple onchange={(e) => pickFolder(e.currentTarget.files)} />
          </label>
        {/if}
      </div>
      {#if zipFile}<p class="meta" role="status">{w.choose.zipPicked(zipFile.name)}</p>
      {:else if folderFiles.length}<p class="meta" role="status">{w.choose.folderPicked(folderName(), folderFiles.length)}</p>{/if}
      <p class="read nothing">{w.choose.nothingSaved}</p>
      <div><button type="submit" class="btn btn-main" disabled={full}>{w.choose.send}</button></div>
    {:else}
      <div class="sending">
        <label for="up-bar" class="label">{u.progressLabel}</label>
        {#if phase === 'sending'}<progress id="up-bar" value={loaded} max={total}></progress>{:else}<progress id="up-bar"></progress>{/if}
        <p class="meta">{phase === 'sending' ? u.sending(loaded, total) : u.checking}</p>
        <p class="sr-only" role="status" data-upload-status>{said}</p>
        <!-- once every byte is sent the core may make a waiting import at any moment, so a stop that says "nothing was saved" is no longer offered -->
        {#if phase === 'sending'}<div><button type="button" class="btn" bind:this={stopButton} onclick={() => upload?.stop()}>{u.stop}</button></div>{/if}
      </div>
    {/if}
  </form>

  {#if data.waiting.length || data.waitingFailed}
    <section id="waiting" class="panel waiting" aria-labelledby="waiting-h">
      <h2 id="waiting-h" class="section">{w.waiting.title}</h2>
      {#if data.waitingFailed}<p class="read">{w.waiting.listFailed}</p>{/if}
      <ul class="rows">
        {#each data.waiting as r (r.id)}
          <li>
            <p class="read">{w.waiting.row(r.place.name, when(r))}</p>
            <div class="actions">
              <a class="btn" href={`/import/${r.id}`} aria-label={w.waiting.reviewName(r.place.name, when(r))}>{w.waiting.review}</a>
              <form method="POST" action="?/cancel" use:enhance>
                <input type="hidden" name="id" value={r.id} />
                <button type="submit" class="btn" aria-label={w.waiting.cancelName(r.place.name, when(r))}>{w.waiting.cancel}</button>
              </form>
            </div>
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if data.recent.length}
    <section id="recent" class="panel waiting" aria-labelledby="recent-h">
      <h2 id="recent-h" class="section">{w.recent.title}</h2>
      <ul class="rows">
        {#each data.recent as r (r.id)}
          <li>
            <p class="read">{w.recent.row(r.place.name, doneAt(r))}</p>
            {#if r.result}<p class="meta">{w.done.line(r.result.created, r.result.updated)}</p>{/if}
            {#if finishing(r)}
              <div class="actions"><a class="btn" href={`/import/${r.id}`} aria-label={w.recent.finishName(r.place.name, doneAt(r))}>{w.undo.finishButton}</a></div>
            {:else if canUndo(r)}
              <div class="actions"><a class="btn" href={`/import/${r.id}?undo=ask`} aria-label={w.recent.undoName(r.place.name, doneAt(r))}>{w.recent.undo}</a></div>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

<style>
  .screen { display: grid; gap: var(--space-5); max-width: var(--form-max); }
  .screen > .title:focus { outline: none; }
  .pick { display: grid; gap: var(--space-4); }
  .where { border: 0; padding: 0; margin: 0; display: grid; gap: var(--space-2); min-width: 0; }
  .where legend { padding: 0; margin-bottom: var(--space-2); }
  .choice { display: flex; align-items: center; gap: var(--space-3); min-height: var(--target); }
  .choice input { width: var(--space-5); height: var(--space-5); margin: 0; accent-color: var(--lake); flex: none; }
  .buttons { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  .pickbtn { position: relative; cursor: pointer; }
  /* the input is only visually gone: it stays in the order of the page, and a focus on it rings its button */
  .pickbtn:focus-within { outline: var(--focus-width) solid var(--lake); outline-offset: var(--focus-gap); }
  /* a phone cannot choose a folder */
  .folder { display: none; }
  @media (pointer: fine) { .folder { display: inline-flex; } }
  .sending { display: grid; gap: var(--space-2); }
  progress { width: 100%; height: var(--space-4); accent-color: var(--lake); }
  .waiting .rows { display: grid; gap: var(--space-4); margin-top: var(--space-3); }
  .waiting li { display: grid; gap: var(--space-3); }
  @media (max-width: 699.98px) { .buttons .btn, .pick > div > .btn { width: 100%; } }
</style>
