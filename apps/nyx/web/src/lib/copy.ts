// What every copy button copies, and how it asks the clipboard.

/** "Copied" is shown for this long, in the button and in the one live region. */
export const COPIED_MS = 3000;

/** The text a copy button puts on the clipboard: the lines exactly as given, in order, joined with a new line, none at the end. Never trimmed or changed. */
export const copyLines = (lines: readonly string[]): string => lines.join('\n');

type Clipboard = { writeText(text: string): Promise<void> };

/**
 * Asks the clipboard to take `text`. The clipboard is asked in this very turn, before anything is awaited: Safari lets a copy happen only
 * inside the tap itself. True only when the clipboard took it; no clipboard (an address that is not secure), a refusal and a throw are all false.
 */
export function copyToClipboard(text: string, clipboard: Clipboard | undefined): Promise<boolean> {
  try {
    if (!clipboard) return Promise.resolve(false);
    return clipboard.writeText(text).then(
      () => true,
      () => false,
    );
  } catch {
    return Promise.resolve(false);
  }
}
