// The look (dark or light), kept on <html data-theme> and in localStorage "nyx-theme". The inline script in app.html sets the attribute before the first paint;
// this file only follows it and changes it. Dark is the default.
export type Theme = 'dark' | 'light';
export const KEY = 'nyx-theme';

export const theme = $state<{ value: Theme }>({ value: 'dark' });

/** Read what the page already shows (the inline script set it). */
export function readTheme(): void {
  theme.value = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

export function setTheme(t: Theme): void {
  theme.value = t;
  document.documentElement.setAttribute('data-theme', t);
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* storage blocked: the look still changes for this visit */
  }
}
