import { describe, expect, it } from 'vitest';
import { copyLines, copyToClipboard, COPIED_MS } from '#lib/copy.ts';

const recorder = () => {
  const calls: string[] = [];
  return { calls, clip: { writeText: (t: string): Promise<void> => (calls.push(t), Promise.resolve()) } };
};

describe('what a copy button copies', () => {
  it('is the lines exactly as given, in order, joined with a new line and with none at the end', () => {
    expect(copyLines(['claude mcp add --transport http --scope user nyx https://nyx.example.test/mcp', 'claude mcp login nyx'])).toBe(
      'claude mcp add --transport http --scope user nyx https://nyx.example.test/mcp\nclaude mcp login nyx',
    );
    expect(copyLines(['Set up Nyx'])).toBe('Set up Nyx');
    expect(copyLines(['a', 'b', 'c'])).toBe('a\nb\nc');
  });
  it('touches no line: no trim, no added end, no change of the spaces inside', () => {
    expect(copyLines(['  a  b ', 'c\t'])).toBe('  a  b \nc\t');
    expect(copyLines(['a', ''])).toBe('a\n'); // an empty line the core sent is a line it sent
    expect(copyLines([])).toBe('');
  });
});

describe('copying', () => {
  it('asks the clipboard in the same turn as the tap (nothing awaited first: Safari lets a copy happen only inside the tap)', () => {
    const r = recorder();
    void copyToClipboard('Save my Nyx answers as they are.', r.clip);
    expect(r.calls).toEqual(['Save my Nyx answers as they are.']);
  });
  it('says yes only when the clipboard took it', async () => {
    expect(await copyToClipboard('x', recorder().clip)).toBe(true);
  });
  it('says no when there is no clipboard (an address that is not secure), when it refuses, and when it throws', async () => {
    expect(await copyToClipboard('x', undefined)).toBe(false);
    expect(await copyToClipboard('x', { writeText: () => Promise.reject(new DOMException('no', 'NotAllowedError')) })).toBe(false);
    expect(
      await copyToClipboard('x', {
        writeText: () => {
          throw new Error('no');
        },
      }),
    ).toBe(false);
  });
  it('says "Copied" for 3 seconds', () => {
    expect(COPIED_MS).toBe(3000);
  });
});
