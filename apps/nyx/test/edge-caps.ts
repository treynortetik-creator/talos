/**
 * Every max_size in a Caddy config: the ones written in plain bytes as numbers, and every line that names max_size any other way as `bad`.
 * Caddy also takes units (300MB, 1.5MiB, 1,000k ...: go-humanize, where MB is 10^6 and MiB 2^20); the edge's caps are written in plain bytes only,
 * so they compare exactly with the core's numbers. A comment (a # at the start of a token) is not read.
 */
export function capsIn(text: string): { sizes: number[]; bad: string[] } {
  const sizes: number[] = [], bad: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const code = line.replace(/(^|\s)#.*$/, '$1');
    if (!code.includes('max_size')) continue;
    const m = /^\s*max_size\s+(\d+)\s*$/.exec(code);
    if (m) sizes.push(Number(m[1]));
    else bad.push(line.trim());
  }
  return { sizes, bad };
}
