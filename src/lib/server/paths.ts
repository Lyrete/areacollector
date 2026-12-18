import { resolve } from 'node:path';

/** Root of the local data cache (gitignored). Override with DATA_DIR, e.g. for tests. */
export const DATA_DIR = resolve(process.env.DATA_DIR || 'data');
