// The browser side of the upload: ONE XHR (fetch has no upload progress) to the web app's own POST /import/upload. A zip is one `zip` part; a folder is many `files`
// parts, each named by its relative path. The place goes first, so the core can refuse a place that is not theirs before it reads the files.
// Nothing here reads a file: the browser streams them. The XHR is passed in, so the tests need none.
import { announceStep, errorCodeFor, isImportId } from './import.ts';
import type { ImportErrorCode } from './words-import.ts';

/** The part of an XMLHttpRequest that is used. */
export interface XhrLike {
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(body: FormData): void;
  abort(): void;
  status: number;
  responseText: string;
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null; onload: (() => void) | null };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  ontimeout: (() => void) | null;
}

export interface UploadInput {
  /** mine, company or team:<id> */
  place: string;
  zip: File | null;
  files: File[];
}
export type UploadEnd = { ok: true; id: string } | { ok: false; code: ImportErrorCode | 'signed_out' };
export interface UploadHandlers {
  onProgress(loaded: number, total: number): void;
  /** Every byte has gone: the core is now checking the notes. */
  onSent(): void;
  /** A 25% step has been reached (25, 50, 75, 100): said to a screen reader, never every byte. */
  onStep(percent: number): void;
}
export interface Upload {
  done: Promise<UploadEnd>;
  stop(): void;
}

export function buildForm(input: UploadInput): FormData {
  const fd = new FormData();
  fd.append('place', input.place);
  if (input.zip) fd.append('zip', input.zip, input.zip.name);
  else for (const f of input.files) fd.append('files', f, (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name);
  return fd;
}

export function startUpload(input: UploadInput, h: UploadHandlers, make: () => XhrLike = () => new XMLHttpRequest() as unknown as XhrLike): Upload {
  const x = make();
  let finish: (e: UploadEnd) => void = () => {};
  let over = false;
  const done = new Promise<UploadEnd>((ok) => {
    finish = (e) => {
      if (over) return;
      over = true;
      ok(e);
    };
  });
  let said = 0;
  x.upload.onprogress = (e) => {
    if (over || !e.lengthComputable || e.total <= 0) return;
    h.onProgress(e.loaded, e.total);
    const step = announceStep(e.loaded, e.total, said);
    if (step !== null) {
      said = step;
      h.onStep(step);
    }
  };
  x.upload.onload = () => {
    if (!over) h.onSent();
  };
  x.onload = () => {
    let body = null as { id?: unknown; error?: unknown } | null;
    try {
      body = JSON.parse(x.responseText) as { id?: unknown; error?: unknown } | null;
    } catch {
      /* a gateway's page: no JSON */
    }
    if (x.status === 201) return finish(isImportId(body?.id) ? { ok: true, id: body.id } : { ok: false, code: 'other' });
    if (x.status === 401) return finish({ ok: false, code: 'signed_out' });
    finish({ ok: false, code: errorCodeFor(x.status, typeof body?.error === 'string' ? body.error : null) });
  };
  x.onerror = () => finish({ ok: false, code: 'network' });
  x.ontimeout = () => finish({ ok: false, code: 'network' });
  x.onabort = () => finish({ ok: false, code: 'stopped' });
  x.open('POST', '/import/upload');
  x.setRequestHeader('Accept', 'application/json');
  x.send(buildForm(input));
  return {
    done,
    stop: () => {
      if (!over) {
        finish({ ok: false, code: 'stopped' });
        x.abort();
      }
    },
  };
}
