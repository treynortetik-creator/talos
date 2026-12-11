export const NAME: RegExp;
export function stamp(d: Date): string;
export function verifyFile(file: string, key: string): Promise<number>;
export function prune(dir: string, now: Date, keepDays: number): Promise<string[]>;
export function runBackup(env?: Record<string, string | undefined>, now?: Date, log?: (o: Record<string, unknown>) => void): Promise<{ file: string; name: string; removed: string[] }>;
