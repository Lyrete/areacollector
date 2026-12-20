/** Geofabrik's region index, and downloading the countries' extracts into the cache. */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { countryName } from '../../src/lib/countries';
import { formatBytes, formatDuration } from '../lib/progress';
import { CACHE_DIR, describe, GEOFABRIK, GEOFABRIK_URL, jobs, progress, step } from './context';
import { fetchText, geofabrik } from './http';

/**
 * Geofabrik region id (as in its index, e.g. 'polynesie-francaise') per country code, for countries
 * the index can't settle on its own: several regions list the code, or a smaller sub-region is wanted.
 */
export const GEOFABRIK_REGIONS: Record<string, string> = {};

const INDEX_FILE = resolve(CACHE_DIR, 'index-v1-nogeom.json');
const INDEX_MAX_AGE = 24 * 60 * 60 * 1000;

export const md5Of = async (file: string) => {
	const hash = createHash('md5');
	await pipeline(createReadStream(file), hash);
	return hash.digest('hex');
};

export type IndexRegion = {
	id: string;
	name: string;
	parent?: string;
	'iso3166-1:alpha2'?: string[];
	urls: { pbf?: string; updates?: string; poly?: string };
};

/** A sub-region of a country's extract (Germany's states, Spain's communities…). */
export type SubRegion = { id: string; pbf: string; poly?: string };

export type Extract = {
	pbf: string;
	updates?: string;
	id: string;
	/**
	 * The sub-regions Geofabrik splits the country into (direct children in its index; none for
	 * most small countries). They cover the country, so downloads go region by region.
	 */
	regions: SubRegion[];
};

/** Geofabrik's region index (cached for a day). */
export async function loadIndex(): Promise<IndexRegion[]> {
	const age = await stat(INDEX_FILE).then(
		(s) => Date.now() - s.mtimeMs,
		() => Infinity
	);
	let text: string;
	if (age < INDEX_MAX_AGE) text = await readFile(INDEX_FILE, 'utf8');
	else {
		text = await step('Geofabrik index', fetchText(`${GEOFABRIK_URL}/index-v1-nogeom.json`));
		await mkdir(CACHE_DIR, { recursive: true });
		await writeFile(INDEX_FILE + '.tmp', text);
		await rename(INDEX_FILE + '.tmp', INDEX_FILE);
	}
	const json = JSON.parse(text) as { features: { properties: IndexRegion }[] };
	return json.features.map((f) => f.properties);
}

export let index: Promise<IndexRegion[]> | undefined;

/** The country's extract and its daily diffs, from Geofabrik's index (or GEOFABRIK_REGIONS). */
export async function extractFor(country: string): Promise<Extract> {
	const regions = await (index ??= loadIndex());
	const override = GEOFABRIK_REGIONS[country];
	const matches = override
		? regions.filter((r) => r.id === override)
		: regions.filter((r) => r.urls.pbf && r['iso3166-1:alpha2']?.includes(country));
	if (override && !matches.length)
		throw new Error(`GEOFABRIK_REGIONS names "${override}", which isn't in Geofabrik's index`);
	if (!matches.length) throw new Error(`Geofabrik has no extract for ${countryName(country)}`);
	if (matches.length > 1)
		throw new Error(
			`several Geofabrik regions cover ${countryName(country)} (${matches.map((r) => r.id).join(', ')}); pick one in GEOFABRIK_REGIONS in scripts/geofabrik/regions.ts`
		);
	// Downloads go through GEOFABRIK_URL (a mock in tests).
	const { id, urls } = matches[0];
	const local = (url: string) => url.replace(GEOFABRIK, GEOFABRIK_URL);
	return {
		id,
		pbf: local(urls.pbf!),
		updates: urls.updates && local(urls.updates),
		regions: regions
			.filter((r) => r.parent === id && r.urls.pbf)
			.map((r) => ({ id: r.id, pbf: local(r.urls.pbf!), poly: r.urls.poly && local(r.urls.poly) }))
	};
}

/** The latest daily diff of the extract: its sequence number and time (from updates/state.txt). */
export async function readState(extract: Extract) {
	const state = await step('Geofabrik', fetchText(`${extract.updates}/state.txt`));
	const sequence = Number(/^sequenceNumber=(\d+)/m.exec(state)?.[1]);
	if (!Number.isFinite(sequence)) throw new Error(`Unreadable state.txt for ${extract.id}`);
	// "timestamp=2026-12-18T21\:21\:19Z" (colons escaped, as in Java properties files).
	const timestamp = /^timestamp=(.+)$/m.exec(state)?.[1].replace(/\\/g, '').trim();
	return { sequence, timestamp };
}

/** "finland" for …/finland-latest.osm.pbf. */
export const extractName = (url: string) =>
	basename(new URL(url).pathname).replace(/-latest\.osm\.pbf$/, '');
export const extractUrl = (url: string) => url;
export const extractFile = (url: string) => resolve(CACHE_DIR, basename(new URL(url).pathname));

/** Whether the cached extract is the one with this md5. */
export const isCached = async (region: string, md5: string) =>
	existsSync(extractFile(region)) &&
	(await readFile(extractFile(region) + '.md5', 'utf8').catch(() => '')).trim() === md5;

/** Downloads an extract into the cache, checking its md5; reports each chunk's size. */
export async function download(region: string, md5: string, onBytes: (n: number) => void) {
	const file = extractFile(region);
	await mkdir(CACHE_DIR, { recursive: true });
	// A retry starts over (rewriting the .part file); progress counts the lost bytes back out.
	const got = await geofabrik(extractUrl(region), async (res) => {
		if (!res.body) throw new Error('empty response');
		const hash = createHash('md5');
		let received = 0;
		const count = new Transform({
			transform(chunk: Buffer, _enc, cb) {
				hash.update(chunk);
				received += chunk.length;
				onBytes(chunk.length);
				cb(null, chunk);
			}
		});
		try {
			await pipeline(
				Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
				count,
				createWriteStream(file + '.part')
			);
		} catch (e) {
			onBytes(-received);
			throw e;
		}
		return hash.digest('hex');
	});
	if (got !== md5) {
		await rm(file + '.part', { force: true });
		throw new Error(
			`Downloaded ${extractName(region)} has md5 ${got}, expected ${md5} (updated meanwhile? retry)`
		);
	}
	await rename(file + '.part', file);
	await writeFile(file + '.md5', md5);
}

/** Size of an extract, for the progress total (undefined if the server doesn't say). */
export async function sizeOf(region: string) {
	const length = await geofabrik(
		extractUrl(region),
		async (res) => res.headers.get('content-length'),
		{ method: 'HEAD' }
	).catch(() => null);
	return Number(length) || undefined;
}

/**
 * Downloads the extracts at most `jobs` at a time, with a combined progress line (and, in a
 * terminal, a line per download in progress).
 * Returns the error per region that failed.
 */
export async function downloadAll(
	items: { region: string; md5: string }[],
	/** Runs after each successful download (a failure counts as the download's). */
	after?: (item: { region: string; md5: string }) => Promise<void>
) {
	const errors = new Map<string, unknown>();
	if (!items.length) return errors;
	const sizes = await Promise.all(items.map((i) => sizeOf(i.region)));
	const total = sizes.every((n) => n !== undefined)
		? sizes.reduce((a: number, n) => a + n!, 0)
		: undefined;
	const what = items.length === 1 ? extractName(items[0].region) : `${items.length} extracts`;
	const label = `Downloading ${what}`;
	progress.phase(label, { done: 0, total, unit: 'bytes' });
	const started = Date.now();
	// Bytes so far per download in progress, in the order they started.
	const active = new Map<string, { got: number; size?: number }>();
	let queued = items.length;
	let done = 0;
	const report = () => {
		const sec = (Date.now() - started) / 1000;
		const parts = [`${active.size} active`];
		if (queued) parts.push(`${queued} queued`);
		if (sec >= 1) parts.push(`${formatBytes(Math.round(done / sec))}/s`);
		// CI shows no rows: name the downloads in its line instead (at most --jobs of them).
		if (progress.mode === 'ci' && active.size)
			parts.push(`active: ${[...active.keys()].join(', ')}`);
		progress.update({
			done,
			detail: parts.join(' · '),
			rows: [...active].map(([name, a]) => ({ label: name, done: a.got, total: a.size }))
		});
	};
	const queue = [...items];
	await Promise.all(
		Array.from({ length: Math.min(jobs, items.length) }, async () => {
			for (let item = queue.shift(); item; item = queue.shift()) {
				const name = extractName(item.region);
				const size = sizes[items.indexOf(item)];
				const entry = { got: 0, size };
				active.set(name, entry);
				queued--;
				report();
				const itemStarted = Date.now();
				try {
					await download(item.region, item.md5, (n) => {
						entry.got += n;
						done += n;
						report();
					});
					await after?.(item);
					progress.log(
						`✓ ${name} · ${formatBytes(entry.got)} · ${formatDuration(Date.now() - itemStarted)}`
					);
				} catch (e) {
					// Keep the total meaningful: count the failed download's missing part as done.
					if (size !== undefined) done += Math.max(0, size - entry.got);
					errors.set(item.region, e);
					progress.log(`${name}: download failed: ${describe(e)}`);
				} finally {
					active.delete(name);
					report();
				}
			}
		})
	);
	progress.end(formatBytes(done));
	return errors;
}
