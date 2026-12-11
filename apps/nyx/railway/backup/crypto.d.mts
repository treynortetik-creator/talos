export function keyOk(key: unknown): boolean;
export function encrypt(source: AsyncIterable<Buffer> | Iterable<Buffer>, key: string): AsyncGenerator<Buffer>;
export function decrypt(source: AsyncIterable<Buffer> | Iterable<Buffer>, key: string): AsyncGenerator<Buffer>;
