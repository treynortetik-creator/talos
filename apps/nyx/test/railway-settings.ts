// Each service's Railway settings, read from the table in DEPLOY.md section 1 (header "| Service | Dockerfile path | ..."),
// which is what a deployer types into the Railway dashboard. The repository has no Railway settings file, so the tests that
// check start commands, Dockerfile paths and restart policies read them from here.
import { readFileSync } from 'node:fs';

export type RailwaySettings = {
  dockerfilePath: string;
  startCommand: string;
  healthcheckPath?: string;
  healthcheckTimeout?: number;
  restartPolicy: 'on failure' | 'always' | 'never';
  maxRetries?: number;
  cron?: string;
};

const HEADER = '| Service | Dockerfile path | Start command | Healthcheck path | Healthcheck timeout | Restart policy | Max retries | Cron (UTC) |';
const POLICIES = ['on failure', 'always', 'never'] as const;

/** Parses the settings table out of DEPLOY.md's text; throws when the table or a cell is not what the tests expect. */
export function parseRailwaySettings(deployMd: string): Record<string, RailwaySettings> {
  const lines = deployMd.split('\n');
  const at = lines.findIndex((l) => l.trim() === HEADER);
  if (at < 0) throw new Error('DEPLOY.md: the Railway settings table is missing');
  const out: Record<string, RailwaySettings> = {};
  for (const line of lines.slice(at + 2)) {
    if (!line.startsWith('|')) break;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim().replace(/^`(.*)`$/, '$1'));
    if (cells.length !== 8) throw new Error(`DEPLOY.md: a settings row has ${cells.length} cells, not 8: ${line}`);
    const [name, dockerfilePath, startCommand, path, timeout, policy, retries, cron] = cells;
    if (!POLICIES.includes(policy as (typeof POLICIES)[number])) throw new Error(`DEPLOY.md: ${name}: unknown restart policy "${policy}"`);
    const num = (v: string, what: string) => { if (!/^\d+$/.test(v)) throw new Error(`DEPLOY.md: ${name}: ${what} "${v}" is not a number`); return Number(v); };
    out[name] = {
      dockerfilePath,
      startCommand,
      restartPolicy: policy as RailwaySettings['restartPolicy'],
      ...(path ? { healthcheckPath: path } : {}),
      ...(timeout ? { healthcheckTimeout: num(timeout, 'healthcheck timeout') } : {}),
      ...(retries ? { maxRetries: num(retries, 'max retries') } : {}),
      ...(cron ? { cron } : {}),
    };
  }
  return out;
}

export const RAILWAY: Record<string, RailwaySettings> = parseRailwaySettings(readFileSync(new URL('../DEPLOY.md', import.meta.url), 'utf8'));

/** One service's settings; throws for a service the table does not list. */
export function railwaySettings(name: string): RailwaySettings {
  const s = RAILWAY[name];
  if (!s) throw new Error(`DEPLOY.md's settings table has no row for ${name}`);
  return s;
}
