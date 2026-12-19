/** Options, progress output, error reporting and the store, shared by the Geofabrik script's parts. */
import { resolve } from 'node:path';
import { storeFromEnv } from '../../src/lib/server/boundary-store';
import { DATA_DIR } from '../../src/lib/server/paths';
import { createProgress, parseProgressArgs } from '../lib/progress';

export const GEOFABRIK = 'https://download.geofabrik.de';
/** Base URL of the downloads (the index's URLs are rewritten onto it; for testing with a mock). */
export const GEOFABRIK_URL = (process.env.GEOFABRIK_URL || GEOFABRIK).replace(/\/$/, '');
export const CACHE_DIR = resolve(DATA_DIR, 'geofabrik');
/** More daily diffs than this to check: just rebuild (downloading the extract is about as cheap). */
export const MAX_DIFFS = 90;

const { mode, intervalSec, rest } = parseProgressArgs(process.argv.slice(2));
export const progress = createProgress({ name: 'data:geofabrik', mode, intervalSec });
export const flags = new Set<string>();
export const ids: string[] = [];
export let input: string | undefined;
export let output: string | undefined;
export let jobs = 2;
for (let i = 0; i < rest.length; i++) {
	const a = rest[i];
	if (a === '--input') {
		if (!rest[i + 1]) fail('--input needs a file');
		input = resolve(rest[++i]);
	} else if (a === '--output') {
		if (!rest[i + 1]) fail('--output needs a file');
		output = resolve(rest[++i]);
	} else if (a === '--jobs') {
		jobs = Number(rest[++i]);
		if (!Number.isInteger(jobs) || jobs < 1 || jobs > 4) fail('--jobs takes 1 to 4');
	} else if (
		[
			'--force',
			'--full',
			'--local',
			'--check',
			'--reprocess',
			'--prune-cache',
			'--delete',
			'--hard',
			'--yes'
		].includes(a)
	)
		flags.add(a);
	else if (a.startsWith('--')) fail(`Unknown option ${a}`);
	else ids.push(a);
}
if (flags.has('--delete')) {
	const building = ['--force', '--full', '--local', '--check', '--reprocess'].filter((f) =>
		flags.has(f)
	);
	if (input) building.push('--input');
	if (output) building.push('--output');
	if (building.length) fail(`--delete doesn't go with ${building.join(', ')}`);
} else {
	const deleting = ['--hard', '--yes'].filter((f) => flags.has(f));
	if (deleting.length)
		fail(`${deleting.join(' and ')} only go${deleting.length === 1 ? 'es' : ''} with --delete`);
}
if (flags.has('--reprocess')) {
	const other = ['--force', '--full'].filter((f) => flags.has(f));
	if (input) other.push('--input');
	if (other.length)
		fail(`--reprocess rebuilds from the stored boundaries; it doesn't go with ${other.join(', ')}`);
}

export function fail(msg: string): never {
	progress.stop();
	console.error(msg);
	process.exit(1);
}

/** The boundary store (the entry point checks that one is configured). */
export const openStore = () => storeFromEnv({ explicitToken: true })!;

/** Says which service a failure came from ("Blob store: fetch failed (…)"). */
export async function step<T>(what: string, work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (e) {
		throw new Error(`${what}: ${describe(e)}`, { cause: e });
	}
}

/** An error's message and code, plus its inner errors (one per address of a failed connection). */
export function reason(e: unknown): string {
	if (!(e instanceof Error)) return String(e);
	const code = (e as { code?: string }).code;
	const inner = e instanceof AggregateError ? e.errors.map(reason).join('; ') : '';
	return [e.message, code && !e.message.includes(code) ? code : '', inner]
		.filter(Boolean)
		.join(' ');
}

export function describe(e: unknown) {
	// Node's fetch reports network problems as "fetch failed", with the reason in `cause`.
	const cause = e instanceof Error && e.cause ? reason(e.cause) : '';
	const own = e instanceof Error ? e.message : String(e);
	const msg = cause && !own.includes(cause) ? `${own} (${cause})` : own;
	const hint = /\b403\b|access denied/i.test(msg)
		? '\n  Blob refused the token: check BLOB_READ_WRITE_TOKEN in .env.local (if it was rotated, copy it again from Vercel → Storage → the Blob store → .env.local tab).'
		: /geofabrik/i.test(msg) &&
			  /ECONNREFUSED/.test(msg) &&
			  !/\bE(?!CONNREFUSED\b)[A-Z]{4,}\b/.test(msg)
			? "\n  Geofabrik refused the connection on every server it tried: it is probably limiting this machine's address (e.g. after many full downloads). Wait a few hours or days before running again, and avoid --force."
			: '';
	return msg + hint;
}

export function failed(country: string, e: unknown) {
	progress.stop();
	console.error(`${country}: ${describe(e)}`);
	process.exitCode = 1;
}
