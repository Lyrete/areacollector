/**
 * Builds the deployment's boundary layers from Geofabrik extracts and uploads them to the
 * boundary store (Vercel Blob), as an alternative to the server's Overpass refresh.
 * Runs locally (the extracts are large), normally in Docker: `pnpm data:geofabrik:docker`.
 *
 *   pnpm data:geofabrik                      every default layer (config.ts DEFAULT_LAYERS)
 *   pnpm data:geofabrik FI-8 SE-7            only these layers (FIN-8 or finland-8 work too)
 *   pnpm data:geofabrik --force              rebuild even if the extract hasn't changed
 *   pnpm data:geofabrik FI-8 --input x.pbf   use a local extract instead of downloading
 *   pnpm data:geofabrik --local              also write data/boundaries/<CC>/<LEVEL>.geojson
 *   pnpm data:geofabrik --jobs 1             downloads at a time (default 2; Geofabrik is a free service)
 *
 * Each country's extract is found in Geofabrik's region index (by ISO 3166-1 code).
 *
 * 1. Per country, compare Geofabrik's .md5 with the one the stored layers were built from (skip if
 *    unchanged).
 * 2. Download the extracts that changed into data/geofabrik/ (reused while current), a few at a time.
 * 3. Per country, keep only boundary relations with osmium, assemble them, and process them exactly
 *    like Overpass data.
 *
 * Store: BLOB_READ_WRITE_TOKEN (Vercel Blob), or BOUNDARY_STORE_DIR (a folder, for testing).
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { booleanPointInPolygon, pointOnFeature } from '@turf/turf';
import type { Feature, MultiPolygon, Polygon } from 'geojson';
import { DEFAULT_LAYERS, layerId } from '../src/lib/config';
import { countryName, toAlpha2 } from '../src/lib/countries';
import { boundaryPath, buildBoundaries, type RawBoundary } from '../src/lib/server/boundaries';
import { storeLayer } from '../src/lib/server/boundary-refresh';
import {
	PROCESSING_VERSION,
	storeFromEnv,
	type LayerStatus
} from '../src/lib/server/boundary-store';
import { DATA_DIR } from '../src/lib/server/paths';
import { createProgress, formatBytes, parseProgressArgs } from './lib/progress';

/**
 * Geofabrik region id (as in its index, e.g. 'polynesie-francaise') per country code, for countries
 * the index can't settle on its own: several regions list the code, or a smaller sub-region is wanted.
 */
const GEOFABRIK_REGIONS: Record<string, string> = {};

const GEOFABRIK = 'https://download.geofabrik.de';
/** Base URL of the downloads (the index's URLs are rewritten onto it; for testing with a mock). */
const GEOFABRIK_URL = (process.env.GEOFABRIK_URL || GEOFABRIK).replace(/\/$/, '');
const CACHE_DIR = resolve(DATA_DIR, 'geofabrik');
const INDEX_FILE = resolve(CACHE_DIR, 'index-v1-nogeom.json');
const INDEX_MAX_AGE = 24 * 60 * 60 * 1000;
const run = promisify(execFile);

const { mode, intervalSec, rest } = parseProgressArgs(process.argv.slice(2));
const progress = createProgress({ name: 'data:geofabrik', mode, intervalSec });
const flags = new Set<string>();
const ids: string[] = [];
let input: string | undefined;
let jobs = 2;
for (let i = 0; i < rest.length; i++) {
	const a = rest[i];
	if (a === '--input') {
		if (!rest[i + 1]) fail('--input needs a file');
		input = resolve(rest[++i]);
	} else if (a === '--jobs') {
		jobs = Number(rest[++i]);
		if (!Number.isInteger(jobs) || jobs < 1 || jobs > 4) fail('--jobs takes 1 to 4');
	} else if (a === '--force' || a === '--local') flags.add(a);
	else if (a.startsWith('--')) fail(`Unknown option ${a}`);
	else ids.push(a);
}

function fail(msg: string): never {
	progress.stop();
	console.error(msg);
	process.exit(1);
}

type Target = { country: string; level: number };

function parseTargets(): Map<string, number[]> {
	const unknown: string[] = [];
	const targets: Target[] = ids.length
		? ids.flatMap((id) => {
				// Country (code or name, which may contain hyphens), then the level after the last hyphen.
				const m = /^(.+)-(\d{1,2})$/.exec(id);
				if (!m) fail(`Expected layers like FI-8, FIN-8 or finland-8, got "${id}"`);
				const country = toAlpha2(m[1]);
				if (!country) {
					unknown.push(id);
					return [];
				}
				return [{ country, level: Number(m[2]) }];
			})
		: DEFAULT_LAYERS;
	if (unknown.length)
		fail(
			`Not an ISO 3166 country code or English country name: ${unknown.map((u) => `"${u}"`).join(', ')}`
		);
	const byCountry = new Map<string, number[]>();
	for (const t of targets) byCountry.set(t.country, [...(byCountry.get(t.country) ?? []), t.level]);
	if (input && byCountry.size > 1) fail('--input takes one country’s layers only');
	return byCountry;
}

async function fetchText(url: string) {
	const res = await fetch(url, { headers: { 'User-Agent': 'areacollector/0.1' } });
	if (!res.ok) throw new Error(`${url} responded ${res.status}`);
	return res.text();
}

const md5Of = async (file: string) => {
	const hash = createHash('md5');
	await pipeline(createReadStream(file), hash);
	return hash.digest('hex');
};

type IndexRegion = {
	id: string;
	name: string;
	parent?: string;
	'iso3166-1:alpha2'?: string[];
	urls: { pbf?: string };
};

/** Geofabrik's region index (cached for a day). */
async function loadIndex(): Promise<IndexRegion[]> {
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

let index: Promise<IndexRegion[]> | undefined;

/** The URL of the country's .osm.pbf extract, from Geofabrik's index (or GEOFABRIK_REGIONS). */
async function extractFor(country: string): Promise<string> {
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
			`several Geofabrik regions cover ${countryName(country)} (${matches.map((r) => r.id).join(', ')}); pick one in GEOFABRIK_REGIONS in ${import.meta.filename}`
		);
	// Downloads go through GEOFABRIK_URL (a mock in tests).
	return matches[0].urls.pbf!.replace(GEOFABRIK, GEOFABRIK_URL);
}

/** "finland" for …/finland-latest.osm.pbf. */
const extractName = (url: string) =>
	basename(new URL(url).pathname).replace(/-latest\.osm\.pbf$/, '');
const extractUrl = (url: string) => url;
const extractFile = (url: string) => resolve(CACHE_DIR, basename(new URL(url).pathname));

/** Whether the cached extract is the one with this md5. */
const isCached = async (region: string, md5: string) =>
	existsSync(extractFile(region)) &&
	(await readFile(extractFile(region) + '.md5', 'utf8').catch(() => '')).trim() === md5;

/** Downloads an extract into the cache, checking its md5; reports each chunk's size. */
async function download(region: string, md5: string, onBytes: (n: number) => void) {
	const file = extractFile(region);
	await mkdir(CACHE_DIR, { recursive: true });
	const res = await fetch(extractUrl(region), { headers: { 'User-Agent': 'areacollector/0.1' } });
	if (!res.ok || !res.body) throw new Error(`${extractUrl(region)} responded ${res.status}`);
	const hash = createHash('md5');
	const count = new Transform({
		transform(chunk: Buffer, _enc, cb) {
			hash.update(chunk);
			onBytes(chunk.length);
			cb(null, chunk);
		}
	});
	await pipeline(
		Readable.fromWeb(res.body as import('node:stream/web').ReadableStream),
		count,
		createWriteStream(file + '.part')
	);
	const got = hash.digest('hex');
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
async function sizeOf(region: string) {
	const res = await fetch(extractUrl(region), {
		method: 'HEAD',
		headers: { 'User-Agent': 'areacollector/0.1' }
	}).catch(() => null);
	return Number(res?.headers.get('content-length')) || undefined;
}

/**
 * Downloads the extracts at most `jobs` at a time, with one combined progress line.
 * Returns the error per region that failed.
 */
async function downloadAll(items: { region: string; md5: string }[]) {
	const errors = new Map<string, unknown>();
	if (!items.length) return errors;
	const sizes = await Promise.all(items.map((i) => sizeOf(i.region)));
	const total = sizes.every((n) => n !== undefined)
		? sizes.reduce((a: number, n) => a + n!, 0)
		: undefined;
	const names = items.map((i) => extractName(i.region)).join(', ');
	progress.phase(`Downloading ${names}`, { done: 0, total, unit: 'bytes' });
	const started = Date.now();
	const active = new Set<string>();
	let done = 0;
	const report = () => {
		const sec = (Date.now() - started) / 1000;
		const speed = sec >= 1 ? ` · ${formatBytes(Math.round(done / sec))}/s` : '';
		progress.update({ done, detail: `${active.size} active${speed}` });
	};
	const queue = [...items];
	await Promise.all(
		Array.from({ length: Math.min(jobs, items.length) }, async () => {
			for (let item = queue.shift(); item; item = queue.shift()) {
				const name = extractName(item.region);
				active.add(name);
				let got = 0;
				try {
					await download(item.region, item.md5, (n) => {
						got += n;
						done += n;
						report();
					});
				} catch (e) {
					// Keep the total meaningful: count the failed download's missing part as done.
					const size = sizes[items.indexOf(item)];
					if (size !== undefined) done += Math.max(0, size - got);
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

type ExportedFeature = Feature<Polygon | MultiPolygon, Record<string, string>>;

/** Boundary relations of the extract, assembled into polygons by osmium. */
async function extractBoundaries(country: string, pbf: string) {
	const filtered = resolve(CACHE_DIR, `${country}-boundaries.osm.pbf`);
	const exported = resolve(CACHE_DIR, `${country}-boundaries.geojsonseq`);
	await mkdir(CACHE_DIR, { recursive: true });
	progress.phase(`Filtering boundary relations (${country})`);
	// Keeps the relations' member ways and nodes too.
	await run('osmium', [
		'tags-filter',
		pbf,
		'r/boundary=administrative',
		'-o',
		filtered,
		'--overwrite'
	]);
	progress.end();
	progress.phase(`Assembling polygons (${country})`);
	await run(
		'osmium',
		[
			'export',
			filtered,
			'-f',
			'geojsonseq',
			'--geometry-types=polygon',
			'-a',
			'type,id',
			'-o',
			exported,
			'--overwrite'
		],
		{ maxBuffer: 64 * 1024 * 1024 }
	);
	const features = (await readFile(exported, 'utf8'))
		.split('\n')
		// geojsonseq records start with an ASCII record separator.
		.map((line) => (line.startsWith('\u001e') ? line.slice(1) : line).trim())
		.filter(Boolean)
		.map((line) => JSON.parse(line) as ExportedFeature)
		.filter((f) => f.properties['@type'] === 'relation');
	// Every boundary relation, assembled or not (OPL: one object per line, tags after " T").
	const { stdout } = await run('osmium', ['cat', filtered, '-t', 'relation', '-f', 'opl'], {
		maxBuffer: 256 * 1024 * 1024
	});
	const relations = stdout
		.split('\n')
		.filter((line) => line.startsWith('r'))
		.map((line) => ({ id: line.slice(1, line.indexOf(' ')), tags: oplTags(line) }));
	progress.end(`${features.length} of ${relations.length} boundary relations assembled`);
	return { features, relations };
}

/** Tags of an OPL line ("… Tkey=value,key2=value2 …", special characters as %hex%). */
function oplTags(line: string): Record<string, string> {
	const field =
		line
			.split(' ')
			.find((f) => f.startsWith('T'))
			?.slice(1) ?? '';
	const decode = (s: string) =>
		s.replace(/%([0-9a-fA-F]+)%/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
	return Object.fromEntries(
		field
			.split(',')
			.filter(Boolean)
			.map((kv) => kv.split('=').map(decode) as [string, string])
	);
}

/** Keeps the boundaries inside the country (like Overpass `area["ISO3166-1"=CC]`). */
function inCountry(country: string, features: ExportedFeature[]) {
	const border = features.find(
		(f) => f.properties.admin_level === '2' && f.properties['ISO3166-1'] === country
	);
	if (!border) {
		progress.log(
			`${country}: the country's own border (admin_level=2, ISO3166-1=${country}) isn't in the extract; keeping every boundary`
		);
		return features;
	}
	return features.filter((f) => booleanPointInPolygon(pointOnFeature(f), border));
}

type Plan = {
	country: string;
	levels: number[];
	/** URL of the extract ('' with --input). */
	region: string;
	md5: string;
	previous: Map<number, LayerStatus | null>;
};

/** Reads the extract's md5 and the stored layers; null if they're already built from it. */
async function check(country: string, levels: number[]): Promise<Plan | null> {
	const store = storeFromEnv({ explicitToken: true })!;
	progress.phase(`Checking ${country} for updates`);
	const region = input ? '' : await extractFor(country);
	const md5 = input
		? await md5Of(input)
		: (await step('Geofabrik', fetchText(`${region}.md5`))).trim().split(/\s+/)[0];
	const previous = new Map(
		await step(
			'Blob store',
			Promise.all(levels.map(async (l) => [l, await store.getStatus(layerId(country, l))] as const))
		)
	);
	const current = [...previous.values()].every(
		(s) =>
			s?.source === 'geofabrik' &&
			s.sourceMd5 === md5 &&
			s.processing === PROCESSING_VERSION &&
			s.dataPath
	);
	if (current && !flags.has('--force')) {
		progress.end(`extract unchanged (md5 ${md5}), skipping`);
		return null;
	}
	progress.end(current ? `md5 ${md5} (--force)` : `update needed (md5 ${md5})`);
	return { country, levels, region, md5, previous };
}

async function build({ country, levels, region, md5, previous }: Plan) {
	const store = storeFromEnv({ explicitToken: true })!;
	const extracted = await extractBoundaries(country, input ?? extractFile(region));
	const features = inCountry(country, extracted.features);
	const raw: RawBoundary[] = features.map((f) => ({
		relationId: f.properties['@id'],
		tags: f.properties,
		geometry: f.geometry
	}));

	for (const level of levels) {
		const id = layerId(country, level);
		progress.phase(`Simplifying ${id}`);
		const { collection } = buildBoundaries(raw, country, level);
		progress.end(`${collection.features.length} boundaries`);
		// osmium skips relations whose polygons it can't build: broken in OSM (the Overpass path
		// would keep them as they are), or cut off at the extract's edge (often a neighbour's).
		const built = new Set(extracted.features.map((f) => String(f.properties['@id'])));
		const unbuilt = extracted.relations.filter(
			(r) => r.tags.admin_level === String(level) && !built.has(r.id)
		);
		if (unbuilt.length)
			progress.log(
				`${id}: ${unbuilt.length} relation(s) couldn't be assembled (invalid geometry, or cut off at the extract's edge): ${unbuilt
					.slice(0, 10)
					.map((r) => `${r.tags.name ?? '?'} (r${r.id})`)
					.join(', ')}${unbuilt.length > 10 ? ', …' : ''}`
			);
		if (collection.features.length === 0) {
			progress.log(`${id}: no admin_level=${level} boundaries in the extract; not stored`);
			process.exitCode = 1;
			continue;
		}
		const { unchanged, bytes, status } = await storeLayer(store, id, collection, {
			previous: previous.get(level) ?? null,
			source: 'geofabrik',
			sourceMd5: md5
		});
		progress.log(
			`${id}: ${unchanged ? 'unchanged' : 'stored'} · ${collection.features.length} boundaries · ${formatBytes(bytes)} · ${status.version}`
		);
		if (flags.has('--local')) {
			const file = boundaryPath(country, level);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file + '.tmp', JSON.stringify(collection));
			await rename(file + '.tmp', file);
			progress.log(`${id}: wrote ${file}`);
		}
	}
}

// The Blob token lives in .env.local (Node's parser handles quoted values; set variables win).
if (existsSync('.env.local')) process.loadEnvFile('.env.local');

if (!storeFromEnv({ explicitToken: true }))
	fail(
		'No boundary store configured. Set BLOB_READ_WRITE_TOKEN (copy it from the Blob store in the Vercel dashboard into .env.local; it is a sensitive variable, so `vercel env pull` cannot fetch it), or BOUNDARY_STORE_DIR for a local folder.'
	);

/** Says which service a failure came from ("Blob store: fetch failed (…)"). */
async function step<T>(what: string, work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (e) {
		throw new Error(`${what}: ${describe(e)}`, { cause: e });
	}
}

/** An error's message and code, plus its inner errors (one per address of a failed connection). */
function reason(e: unknown): string {
	if (!(e instanceof Error)) return String(e);
	const code = (e as { code?: string }).code;
	const inner = e instanceof AggregateError ? e.errors.map(reason).join('; ') : '';
	return [e.message, code && !e.message.includes(code) ? code : '', inner]
		.filter(Boolean)
		.join(' ');
}

function describe(e: unknown) {
	// Node's fetch reports network problems as "fetch failed", with the reason in `cause`.
	const cause = e instanceof Error && e.cause ? reason(e.cause) : '';
	const own = e instanceof Error ? e.message : String(e);
	const msg = cause && !own.includes(cause) ? `${own} (${cause})` : own;
	const hint = /\b403\b|access denied/i.test(msg)
		? '\n  Blob refused the token: check BLOB_READ_WRITE_TOKEN in .env.local (if it was rotated, copy it again from Vercel → Storage → the Blob store → .env.local tab).'
		: '';
	return msg + hint;
}

function failed(country: string, e: unknown) {
	progress.stop();
	console.error(`${country}: ${describe(e)}`);
	process.exitCode = 1;
}

// 1. Which countries have a new extract.
const plans: Plan[] = [];
for (const [country, levels] of parseTargets()) {
	try {
		const plan = await check(country, levels);
		if (plan) plans.push(plan);
	} catch (e) {
		failed(country, e);
	}
}

// 2. Download them (a few at a time), unless cached or given with --input.
// Countries sharing an extract (IL and PS: israel-and-palestine) download it once.
const toDownload = new Map<string, Plan>();
for (const plan of input ? [] : plans) {
	if (toDownload.has(plan.region)) continue;
	if (await isCached(plan.region, plan.md5))
		progress.log(`${plan.country}: using the cached extract (${extractFile(plan.region)})`);
	else toDownload.set(plan.region, plan);
}
const downloadErrors = await downloadAll([...toDownload.values()]);
if (downloadErrors.size) process.exitCode = 1;

// 3. Build and store each country's layers.
for (const plan of plans) {
	if (downloadErrors.has(plan.region)) continue;
	try {
		await build(plan);
	} catch (e) {
		failed(plan.country, e);
	}
}
