/**
 * Builds the deployment's boundary layers from Geofabrik extracts and uploads them to the
 * boundary store (Vercel Blob), as an alternative to the server's Overpass refresh.
 * Runs locally (the extracts are large), normally in Docker: `pnpm data:geofabrik:docker`.
 *
 *   pnpm data:geofabrik                      every layer in the store, plus config.ts DEFAULT_LAYERS
 *   pnpm data:geofabrik FI-8 SE-7            only these layers (FIN-8 or finland-8 work too)
 *   pnpm data:geofabrik --force              rebuild without checking for changes
 *   pnpm data:geofabrik --full               rebuild changed countries from the extract, not by patching
 *   pnpm data:geofabrik --check --output f   only decide which layers need a rebuild (JSON to f)
 *   pnpm data:geofabrik FI-8 --input x.pbf   use a local extract instead of downloading
 *   pnpm data:geofabrik --local              also write data/boundaries/<CC>/<LEVEL>.geojson
 *   pnpm data:geofabrik --jobs 1             downloads at a time (default 2; Geofabrik is a free service)
 *
 * Each country's extract is found in Geofabrik's region index (by ISO 3166-1 code).
 *
 * 1. Per country, check Geofabrik's daily diffs since the last build: a rebuild is only needed if
 *    they touch a boundary relation at our levels (or 2, the border), or one of its ways or nodes.
 *    The boundary objects of the last build are kept in the store (boundaries/<CC>/source.osm.pbf).
 * 2. Rebuild from those boundary objects with the diffs applied, if that leaves no boundary
 *    missing a way or node (a change may use objects only the full extract has). Otherwise, and
 *    for first builds, download the extracts into data/geofabrik/, a few at a time.
 * 3. Per country, keep only boundary relations with osmium, assemble them, and process them exactly
 *    like Overpass data.
 *
 * Store: BLOB_READ_WRITE_TOKEN (Vercel Blob), or BOUNDARY_STORE_DIR (a folder, for testing).
 */
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { booleanPointInPolygon, pointOnFeature } from '@turf/turf';
import type { Feature, MultiPolygon, Polygon } from 'geojson';
import { DEFAULT_LAYERS, layerId } from '../src/lib/config';
import { countryName, toAlpha2 } from '../src/lib/countries';
import { boundaryPath, buildBoundaries, type RawBoundary } from '../src/lib/server/boundaries';
import { storeLayer } from '../src/lib/server/boundary-refresh';
import {
	basisPath,
	PROCESSING_VERSION,
	storeFromEnv,
	writeManifest,
	type LayerStatus
} from '../src/lib/server/boundary-store';
import { deriveLayerName } from '../src/lib/server/layer-names';
import { DATA_DIR } from '../src/lib/server/paths';
import { RetryableError, withRetry } from '../src/lib/server/retry';
import { createProgress, formatBytes, formatDuration, parseProgressArgs } from './lib/progress';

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
/** More daily diffs than this to check: just rebuild (downloading the extract is about as cheap). */
const MAX_DIFFS = 90;
const run = promisify(execFile);

const { mode, intervalSec, rest } = parseProgressArgs(process.argv.slice(2));
const progress = createProgress({ name: 'data:geofabrik', mode, intervalSec });
const flags = new Set<string>();
const ids: string[] = [];
let input: string | undefined;
let output: string | undefined;
let jobs = 2;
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
	} else if (a === '--force' || a === '--full' || a === '--local' || a === '--check') flags.add(a);
	else if (a.startsWith('--')) fail(`Unknown option ${a}`);
	else ids.push(a);
}

function fail(msg: string): never {
	progress.stop();
	console.error(msg);
	process.exit(1);
}

type Target = { country: string; level: number };

/** Without layer arguments: every layer in the store, plus the defaults (built even before they exist). */
async function storedAndDefaultLayers(): Promise<Target[]> {
	const stored = await step('Blob store', storeFromEnv({ explicitToken: true })!.listLayers());
	const ids = new Set(stored);
	const newDefaults = DEFAULT_LAYERS.filter((t) => !ids.has(layerId(t.country, t.level)));
	const targets = [
		...stored.map((id) => {
			const [country, level] = id.split('-');
			return { country, level: Number(level) };
		}),
		...newDefaults
	];
	progress.log(
		`Layers: ${targets.map((t) => layerId(t.country, t.level)).join(', ')} (${stored.length} stored, ${newDefaults.length} new default${newDefaults.length === 1 ? '' : 's'})`
	);
	return targets;
}

async function parseTargets(): Promise<Map<string, number[]>> {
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
		: await storedAndDefaultLayers().catch((e) =>
				fail(`Couldn't list the stored layers: ${describe(e)}`)
			);
	if (unknown.length)
		fail(
			`Not an ISO 3166 country code or English country name: ${unknown.map((u) => `"${u}"`).join(', ')}`
		);
	const byCountry = new Map<string, number[]>();
	for (const t of targets) {
		const levels = byCountry.get(t.country) ?? [];
		if (!levels.includes(t.level)) byCountry.set(t.country, [...levels, t.level]);
	}
	if (input && byCountry.size > 1) fail('--input takes one country’s layers only');
	return byCountry;
}

const RETRY_BASE_MS = Number(process.env.GEOFABRIK_RETRY_BASE_MS) || 10_000;
const RETRY_ATTEMPTS = 4;

/**
 * A request to Geofabrik, retried a few times with growing waits (and any Retry-After) on network
 * errors and 429/5xx, so a brief outage doesn't fail the run. `use` reads the response inside the
 * retry, so a transfer that breaks off is retried too. Other errors fail at once; a 404 is passed
 * to `use` when `allow404` is set.
 */
async function geofabrik<T>(
	url: string,
	use: (res: Response) => Promise<T>,
	{ method = 'GET', allow404 = false }: { method?: string; allow404?: boolean } = {}
): Promise<T> {
	return withRetry(
		async () => {
			let res: Response;
			try {
				res = await fetch(url, { method, headers: { 'User-Agent': 'areacollector/0.1' } });
			} catch (e) {
				throw Object.assign(new RetryableError(e instanceof Error ? e.message : String(e)), {
					cause: e instanceof Error ? e.cause : undefined
				});
			}
			if (res.status === 429 || res.status >= 500) {
				const after = Number(res.headers.get('retry-after'));
				throw new RetryableError(
					`${url} responded ${res.status}`,
					res.status,
					after > 0 ? after * 1000 : undefined
				);
			}
			if (!res.ok && !(allow404 && res.status === 404))
				throw new Error(`${url} responded ${res.status}`);
			try {
				return await use(res);
			} catch (e) {
				throw Object.assign(
					new RetryableError(`${url}: transfer failed (${e instanceof Error ? e.message : e})`),
					{ cause: e }
				);
			}
		},
		{
			attempts: RETRY_ATTEMPTS,
			baseDelayMs: RETRY_BASE_MS,
			maxDelayMs: RETRY_BASE_MS * 6,
			onRetry: (err, next, delay, attempts) =>
				progress.log(
					`Geofabrik: ${describe(err)}; retrying in ${Math.round(delay / 1000)} s (attempt ${next} of ${attempts})`
				)
		}
	);
}

const fetchText = (url: string) => geofabrik(url, (res) => res.text());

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
	urls: { pbf?: string; updates?: string };
};

type Extract = { pbf: string; updates?: string; id: string };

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

/** The country's extract and its daily diffs, from Geofabrik's index (or GEOFABRIK_REGIONS). */
async function extractFor(country: string): Promise<Extract> {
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
			`several Geofabrik regions cover ${countryName(country)} (${matches.map((r) => r.id).join(', ')}); pick one in GEOFABRIK_REGIONS in scripts/geofabrik-upload.ts`
		);
	// Downloads go through GEOFABRIK_URL (a mock in tests).
	const { id, urls } = matches[0];
	return {
		id,
		pbf: urls.pbf!.replace(GEOFABRIK, GEOFABRIK_URL),
		updates: urls.updates?.replace(GEOFABRIK, GEOFABRIK_URL)
	};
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
async function sizeOf(region: string) {
	const length = await geofabrik(
		extractUrl(region),
		async (res) => res.headers.get('content-length'),
		{ method: 'HEAD' }
	).catch(() => null);
	return Number(length) || undefined;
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
	// Queued and active extracts: the label drops each one as it finishes.
	const remaining = items.map((i) => extractName(i.region));
	let done = 0;
	const report = () => {
		const sec = (Date.now() - started) / 1000;
		const speed = sec >= 1 ? ` · ${formatBytes(Math.round(done / sec))}/s` : '';
		const label = remaining.length ? `Downloading ${remaining.join(', ')}` : 'Downloading';
		progress.update({ label, done, detail: `${active.size} active${speed}` });
	};
	const queue = [...items];
	await Promise.all(
		Array.from({ length: Math.min(jobs, items.length) }, async () => {
			for (let item = queue.shift(); item; item = queue.shift()) {
				const name = extractName(item.region);
				active.add(name);
				const itemStarted = Date.now();
				let got = 0;
				try {
					await download(item.region, item.md5, (n) => {
						got += n;
						done += n;
						report();
					});
					progress.log(
						`✓ ${name} · ${formatBytes(got)} · ${formatDuration(Date.now() - itemStarted)}`
					);
				} catch (e) {
					// Keep the total meaningful: count the failed download's missing part as done.
					const size = sizes[items.indexOf(item)];
					if (size !== undefined) done += Math.max(0, size - got);
					errors.set(item.region, e);
					progress.log(`${name}: download failed: ${describe(e)}`);
				} finally {
					active.delete(name);
					remaining.splice(remaining.indexOf(name), 1);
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
async function extractBoundaries(
	country: string,
	pbf: string,
	levels: number[],
	sequence?: number
) {
	const filtered = resolve(CACHE_DIR, `${country}-boundaries.osm.pbf`);
	const leveled = resolve(CACHE_DIR, `${country}-levels.osm.pbf`);
	const exported = resolve(CACHE_DIR, `${country}-boundaries.geojsonseq`);
	await mkdir(CACHE_DIR, { recursive: true });
	progress.phase(`Filtering boundary relations (${country})`);
	// Every admin level, kept as the basis of the next update (with its relations' ways and nodes).
	await run('osmium', [
		'tags-filter',
		pbf,
		'r/boundary=administrative',
		'-o',
		filtered,
		'--overwrite',
		// The basis of the next update: which diffs to apply to it.
		...(sequence === undefined ? [] : [`--output-header=${SEQUENCE_HEADER}=${sequence}`])
	]);
	// Only the levels this build needs (plus the border, and the regions as its fallback): a big
	// country's every level in full detail is gigabytes of GeoJSON.
	await atLevels(filtered, leveled, [...levels, ...REGION_LEVELS]);
	progress.end();
	progress.phase(`Assembling polygons (${country})`);
	await run('osmium', [
		'export',
		leveled,
		'-f',
		'geojsonseq',
		'--geometry-types=polygon',
		'-a',
		'type,id',
		'-o',
		exported,
		'--overwrite'
	]);
	// Line by line: one string of it all can exceed what V8 allows (France: "Invalid string length").
	const features: ExportedFeature[] = [];
	for await (const raw of createInterface({
		input: createReadStream(exported),
		crlfDelay: Infinity
	})) {
		// geojsonseq records start with an ASCII record separator.
		const line = (raw.startsWith('\u001e') ? raw.slice(1) : raw).trim();
		if (!line) continue;
		const f = JSON.parse(line) as ExportedFeature;
		if (f.properties['@type'] === 'relation') features.push(f);
	}
	// Relations cut off at the extract's edge (usually a neighbour's, with only some of its ways in
	// the extract): a member way is missing, or misses nodes. check-refs names each missing object
	// once (with the first relation using it), so match the relations' members against them.
	const incomplete = new Set(
		(await missingRefs(leveled)).flatMap(({ missing, by }) =>
			missing[0] === 'w' ? [missing] : by[0] === 'w' ? [by] : []
		)
	);
	// Every boundary relation at these levels, assembled or not (OPL: one object per line).
	const relations: { id: string; tags: Record<string, string>; cutOff: boolean }[] = [];
	await osmiumLines(['cat', leveled, '-t', 'relation', '-f', 'opl'], (line) => {
		if (!line.startsWith('r')) return;
		const id = line.slice(1, line.indexOf(' '));
		const ways = / M(\S*)/.exec(line)?.[1].match(/w\d+(?=@)/g) ?? [];
		relations.push({ id, tags: oplTags(line), cutOff: ways.some((w) => incomplete.has(w)) });
	});
	progress.end(`${features.length} of ${relations.length} boundary relations assembled`);
	return { features, relations, filtered };
}

/** Runs osmium, handing each line of its output to `onLine` (no limit on the output's size). */
async function osmiumLines(args: string[], onLine: (line: string) => void, okCodes = [0]) {
	const child = spawn('osmium', args, { stdio: ['ignore', 'pipe', 'pipe'] });
	let stderr = '';
	child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
	const exited = new Promise<number>((done, fail) => {
		child.on('error', fail);
		child.on('close', (code) => done(code ?? 1));
	});
	for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity }))
		onLine(line);
	const code = await exited;
	if (!okCodes.includes(code))
		throw new Error(`osmium ${args[0]} failed (exit ${code}): ${stderr.trim()}`);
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
	// The border relation often can't be assembled when the extract leaves part of the country out
	// (Spain without the Canaries): then the country's regions (ISO3166-2=ES-…) stand in for it.
	const regions = border
		? []
		: features.filter(
				(f) =>
					REGION_LEVELS.includes(Number(f.properties.admin_level)) &&
					f.properties['ISO3166-2']?.startsWith(`${country}-`)
			);
	const areas = border ? [border] : regions;
	if (!areas.length) {
		progress.log(
			`${country}: neither the country's border (admin_level=2, ISO3166-1=${country}) nor its regions (admin_level 3–4, ISO3166-2=${country}-…) are in the extract; keeping every boundary`
		);
		return features;
	}
	if (!border)
		progress.log(
			`${country}: the country's border isn't in the extract (cut off); using its ${regions.length} regions (ISO3166-2=${country}-…) instead`
		);
	return features.filter((f) => {
		const point = pointOnFeature(f);
		return areas.some((a) => booleanPointInPolygon(point, a));
	});
}

type Plan = {
	country: string;
	levels: number[];
	source:
		| /** The extract (region '' with --input), downloaded unless cached. */
		  {
				kind: 'extract';
				region: string;
				md5: string;
		  } /** The stored boundaries with the daily diffs applied. */
		| { kind: 'patch'; pbf: string; sequence: number };
	previous: Map<number, LayerStatus | null>;
};

type Decision = {
	country: string;
	levels: number[];
	rebuild: boolean;
	reason: string;
	/** What to build (missing if the check itself failed). */
	plan?: Plan;
};

/** Path of daily diff `seq` under the updates URL: 5005 → 000/005/005.osc.gz. */
const diffPath = (seq: number) =>
	String(seq)
		.padStart(9, '0')
		.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1/$2/$3') + '.osc.gz';

/** Downloads the daily diffs after `from` up to `to` (cached); null if one is gone from the server. */
async function downloadDiffs(extract: Extract, from: number, to: number) {
	const dir = resolve(CACHE_DIR, 'updates', extract.id);
	await mkdir(dir, { recursive: true });
	const files: string[] = [];
	for (let seq = from + 1; seq <= to; seq++) {
		const file = resolve(dir, `${seq}.osc.gz`);
		if (!existsSync(file)) {
			const url = `${extract.updates}/${diffPath(seq)}`;
			const body = await geofabrik(
				url,
				async (res) => (res.status === 404 ? null : new Uint8Array(await res.arrayBuffer())),
				{ allow404: true }
			);
			if (!body) return null;
			await writeFile(file + '.part', body);
			await rename(file + '.part', file);
		}
		files.push(file);
	}
	return files;
}

/** "diff 101" or "diffs 101–105": the diffs after `from` up to `to`. */
const diffRange = (from: number, to: number) =>
	to === from + 1 ? `diff ${to}` : `diffs ${from + 1}–${to}`;

const BORDER_LEVEL = 2; // the country's border, used to keep boundaries inside the country
/** The country's regions: its area when the border relation is cut off (see inCountry). */
const REGION_LEVELS = [3, 4];
const SEQUENCE_HEADER = 'osmosis_replication_sequence_number';

/** The relations at our levels (and the border) with their ways and nodes, as `out`. */
async function atLevels(pbf: string, out: string, levels: number[]) {
	const wanted = [...new Set([...levels, BORDER_LEVEL])].join(',');
	await run('osmium', ['tags-filter', pbf, `r/admin_level=${wanted}`, '-o', out, '--overwrite']);
	return out;
}

/**
 * What the boundaries at our levels refer to but the file lacks: ways of relations, and nodes of
 * ways (the geometry). Label and admin-centre nodes, and subarea relations, don't matter.
 */
async function missingGeometry(pbf: string) {
	return new Set(
		(await missingRefs(pbf))
			.filter(({ missing, by }) => missing[0] === 'w' || by[0] === 'w')
			.map(({ missing }) => missing)
	);
}

/** Every reference the file can't resolve, as { missing: 'w11', by: 'r100' }. */
async function missingRefs(pbf: string) {
	// check-refs exits with 1 when something is missing, and lists it as "w11 in r100".
	const refs: { missing: string; by: string }[] = [];
	await osmiumLines(
		['check-refs', '-r', '--show-ids', pbf],
		(line) => {
			const m = /^([nwr]\d+) in ([wr]\d+)$/.exec(line.trim());
			if (m) refs.push({ missing: m[1], by: m[2] });
		},
		[0, 1]
	);
	return refs;
}

/**
 * The stored boundaries with the daily diffs after them applied, if that gives every boundary at
 * our levels all its ways and nodes. A change can start using objects the basis doesn't hold (a
 * border moved onto an existing road, an existing way added to a relation), which only the full
 * extract has: then the reason to download it instead.
 */
async function patchBasis(
	country: string,
	extract: Extract,
	basis: string,
	levels: number[],
	current: number
): Promise<{ pbf: string; from: number } | { fallback: string }> {
	const from = await sequenceOf(basis);
	if (from === undefined) return { fallback: 'the stored boundaries have no sequence number' };
	if (current - from > MAX_DIFFS)
		return { fallback: `the stored boundaries are ${current - from} days old` };
	const diffs = await step('Geofabrik', downloadDiffs(extract, from, current));
	if (!diffs) return { fallback: `a diff after ${from} is no longer on Geofabrik` };
	const work = resolve(CACHE_DIR, 'patch', country);
	await mkdir(work, { recursive: true });
	const applied = resolve(work, 'applied.osm.pbf');
	await run('osmium', ['apply-changes', basis, ...diffs, '-o', applied, '--overwrite']);
	// Back to boundary objects only (the diffs bring every other changed object along).
	const patched = resolve(work, 'patched.osm.pbf');
	await run('osmium', [
		'tags-filter',
		applied,
		'r/boundary=administrative',
		'-o',
		patched,
		'--overwrite',
		`--output-header=${SEQUENCE_HEADER}=${current}`
	]);
	// Boundaries cut off at the extract's edge miss members already; only new gaps count.
	const before = await missingGeometry(
		await atLevels(basis, resolve(work, 'before.osm.pbf'), levels)
	);
	const after = await missingGeometry(
		await atLevels(patched, resolve(work, 'after.osm.pbf'), levels)
	);
	const gaps = [...after].filter((id) => !before.has(id));
	if (!gaps.length) return { pbf: patched, from };
	const ways = gaps.filter((id) => id[0] === 'w').length;
	const nodes = gaps.length - ways;
	const n = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;
	return {
		fallback: `the changes use ${[ways && n(ways, 'way'), nodes && n(nodes, 'node')].filter(Boolean).join(' and ')} the stored boundaries don't hold`
	};
}

/**
 * What the diffs change among our boundaries: relations tagged boundary=administrative at the
 * levels (or 2), and objects in the basis (those relations with their ways and nodes).
 */
async function boundaryChanges(country: string, basis: string, diffs: string[], levels: number[]) {
	const work = resolve(CACHE_DIR, 'check', country);
	await mkdir(work, { recursive: true });
	const wanted = new Set([...levels, BORDER_LEVEL].map(String));
	// All the days as one change set (latest version of each object).
	const merged = resolve(work, 'changes.osc.gz');
	await run('osmium', ['merge-changes', '-s', ...diffs, '-o', merged, '--overwrite']);
	const opl = resolve(work, 'changes.opl');
	await run('osmium', ['cat', merged, '-f', 'opl', '-o', opl, '--overwrite']);
	const ids: string[] = [];
	let tagged = 0;
	for (const line of (await readFile(opl, 'utf8')).split('\n')) {
		if (!line) continue;
		ids.push(line.slice(0, line.indexOf(' ')));
		if (line.startsWith('r')) {
			const tags = oplTags(line);
			if (tags.boundary === 'administrative' && wanted.has(tags.admin_level)) tagged++;
		}
	}
	// The basis at our levels, then which of the changed objects are in it.
	const levelBasis = await atLevels(basis, resolve(work, 'basis-levels.osm.pbf'), levels);
	const idFile = resolve(work, 'ids.txt');
	await writeFile(idFile, ids.join('\n') + '\n');
	const hits = resolve(work, 'hits.opl');
	// getid exits with 1 when some ids aren't found, which is the normal case here.
	await run('osmium', [
		'getid',
		levelBasis,
		'-i',
		idFile,
		'-f',
		'opl',
		'-o',
		hits,
		'--overwrite'
	]).catch((e: { code?: number }) => {
		if (e.code !== 1) throw e;
	});
	const counts = { relations: 0, ways: 0, nodes: 0 };
	for (const line of (await readFile(hits, 'utf8')).split('\n')) {
		if (line[0] === 'r') counts.relations++;
		else if (line[0] === 'w') counts.ways++;
		else if (line[0] === 'n') counts.nodes++;
	}
	return { changed: ids.length, tagged, ...counts };
}

/** Whether the country's layers need a rebuild, and why. */
async function decide(country: string, levels: number[]): Promise<Decision> {
	const store = storeFromEnv({ explicitToken: true })!;
	progress.phase(`Checking ${country} for updates`);
	const extract = input ? null : await extractFor(country);
	const previous = new Map(
		await step(
			'Blob store',
			Promise.all(levels.map(async (l) => [l, await store.getStatus(layerId(country, l))] as const))
		)
	);
	const md5 = async () =>
		input
			? await md5Of(input)
			: (await step('Geofabrik', fetchText(`${extract!.pbf}.md5`))).trim().split(/\s+/)[0];
	const rebuild = async (reason: string): Promise<Decision> => {
		const source = { kind: 'extract' as const, region: extract?.pbf ?? '', md5: await md5() };
		progress.end(`rebuild: ${reason}`);
		return { country, levels, rebuild: true, reason, plan: { country, levels, source, previous } };
	};
	const unchanged = (reason: string): Decision => {
		progress.end(`unchanged: ${reason}`);
		return { country, levels, rebuild: false, reason };
	};

	if (flags.has('--force')) return rebuild('--force');
	const statuses = [...previous.values()];
	const missing = levels.filter((l) => !previous.get(l)?.dataPath);
	if (missing.length)
		return rebuild(`no stored ${missing.map((l) => layerId(country, l)).join(', ')} yet`);
	if (statuses.some((s) => s!.source !== 'geofabrik'))
		return rebuild('a layer was last built from Overpass');
	if (statuses.some((s) => s!.processing !== PROCESSING_VERSION))
		return rebuild('processing changed since the last build');
	if (input) {
		const sum = await md5();
		return statuses.every((s) => s!.sourceMd5 === sum)
			? unchanged(`same input file (md5 ${sum})`)
			: rebuild('different input file');
	}
	const since = Math.min(...statuses.map((s) => s!.checkedSequence ?? s!.sourceSequence ?? NaN));
	if (!Number.isFinite(since)) return rebuild('the last build predates update checks');
	if (!extract!.updates) return rebuild('Geofabrik has no daily diffs for this region');

	const state = await step('Geofabrik', fetchText(`${extract!.updates}/state.txt`));
	const current = Number(/^sequenceNumber=(\d+)/m.exec(state)?.[1]);
	if (!Number.isFinite(current)) throw new Error(`Unreadable state.txt for ${extract!.id}`);
	if (current <= since) return unchanged(`no new diffs since ${since}`);
	if (current - since > MAX_DIFFS)
		return rebuild(`${current - since} days of diffs to check; rebuilding instead`);
	const basisBytes = await step('Blob store', store.readFile(basisPath(country)));
	if (!basisBytes) return rebuild('no stored boundary basis');

	progress.phase(`Checking ${country}: ${current - since} daily diff(s) after ${since}`);
	const diffs = await step('Geofabrik', downloadDiffs(extract!, since, current));
	if (!diffs) return rebuild(`a diff after ${since} is no longer on Geofabrik`);
	const basis = resolve(CACHE_DIR, 'check', country, 'basis.osm.pbf');
	await mkdir(dirname(basis), { recursive: true });
	await writeFile(basis, basisBytes);
	const c = await boundaryChanges(country, basis, diffs, levels);
	const n = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;
	const touched = [
		c.tagged && `${n(c.tagged, 'boundary relation')} at our levels`,
		c.relations && `${n(c.relations, 'relation')} we use`,
		c.ways && `${n(c.ways, 'way')} we use`,
		c.nodes && `${n(c.nodes, 'node')} we use`
	].filter(Boolean);
	const days = diffRange(since, current);
	if (touched.length) {
		const why = `${days} change ${touched.join(', ')}`;
		if (flags.has('--full')) return rebuild(`${why} (full download: --full)`);
		progress.phase(`Checking ${country}: applying the diffs to the stored boundaries`);
		const patch = await patchBasis(country, extract!, basis, levels, current);
		if ('fallback' in patch) return rebuild(`${why} (full download: ${patch.fallback})`);
		const reason = `${why} (patching the stored boundaries with ${diffRange(patch.from, current)})`;
		progress.end(`rebuild: ${reason}`);
		const source = { kind: 'patch' as const, pbf: patch.pbf, sequence: current };
		return { country, levels, rebuild: true, reason, plan: { country, levels, source, previous } };
	}
	// Nothing for us: remember how far we've looked, so the next check starts there.
	await step(
		'Blob store',
		Promise.all(
			levels.map((l) =>
				store.setStatus(layerId(country, l), { ...previous.get(l)!, checkedSequence: current })
			)
		)
	);
	return unchanged(`${days} change ${n(c.changed, 'object')}, none of our boundaries`);
}

/** The replication sequence in an extract's header (undefined if it has none). */
async function sequenceOf(pbf: string) {
	const { stdout } = await run('osmium', [
		'fileinfo',
		'-g',
		`header.option.${SEQUENCE_HEADER}`,
		pbf
	]).catch(() => ({ stdout: '' }));
	const seq = Number(stdout.trim());
	return stdout.trim() && Number.isFinite(seq) ? seq : undefined;
}

async function build({ country, levels, source, previous }: Plan) {
	const store = storeFromEnv({ explicitToken: true })!;
	const pbf = source.kind === 'patch' ? source.pbf : (input ?? extractFile(source.region));
	const sourceSequence = source.kind === 'patch' ? source.sequence : await sequenceOf(pbf);
	const extracted = await extractBoundaries(country, pbf, levels, sourceSequence);
	const features = inCountry(country, extracted.features);
	const raw: RawBoundary[] = features.map((f) => ({
		relationId: f.properties['@id'],
		tags: f.properties,
		geometry: f.geometry
	}));

	for (const level of levels) {
		const id = layerId(country, level);
		progress.phase(`Simplifying ${id}`);
		const { collection, tagTally } = buildBoundaries(raw, country, level);
		progress.end(`${collection.features.length} boundaries`);
		// osmium skips relations whose polygons it can't build: cut off at the extract's edge
		// (normally a neighbour's), or broken in OSM (the Overpass path would keep them as they are).
		const built = new Set(extracted.features.map((f) => String(f.properties['@id'])));
		const unbuilt = extracted.relations.filter(
			(r) => r.tags.admin_level === String(level) && !built.has(r.id)
		);
		const cutOff = unbuilt.filter((r) => r.cutOff);
		const broken = unbuilt.filter((r) => !r.cutOff);
		const named = (rs: typeof unbuilt, max: number, ids: boolean) =>
			rs
				.slice(0, max)
				.map((r) => `${r.tags.name ?? '?'}${ids ? ` (r${r.id})` : ''}`)
				.join(', ') + (rs.length > max ? ', …' : '');
		if (cutOff.length)
			progress.log(
				`${id}: ${cutOff.length} relation(s) cut off at the extract's edge (normally a neighbour's; its own country's extract has it complete): ${named(cutOff, 5, false)}`
			);
		// These are worth fixing on openstreetmap.org: all of them, with ids.
		if (broken.length)
			progress.log(
				`${id}: ${broken.length} relation(s) couldn't be assembled although complete (invalid geometry in OSM): ${named(broken, Infinity, true)}`
			);
		if (collection.features.length === 0) {
			progress.log(`${id}: no admin_level=${level} boundaries in the extract; not stored`);
			process.exitCode = 1;
			continue;
		}
		// A display name for layers config.ts doesn't name (Wikidata, then OSM tags; never fails).
		progress.phase(`Naming ${id}`);
		const derived = await deriveLayerName(collection.features, country, tagTally, {
			warn: (message) => progress.log(`${id}: ${message}`)
		});
		progress.end(derived?.label ?? 'no name found');
		const { unchanged, bytes, status } = await storeLayer(store, id, collection, {
			previous: previous.get(level) ?? null,
			source: 'geofabrik',
			sourceMd5: source.kind === 'extract' ? source.md5 : undefined,
			sourceSequence,
			name: derived ? { label: derived.label, unit: derived.unit } : undefined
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
	// The basis of the next update check: this build's boundary objects.
	await step('Blob store', store.putFile(basisPath(country), await readFile(extracted.filtered)));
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
		: /geofabrik/i.test(msg) &&
			  /ECONNREFUSED/.test(msg) &&
			  !/\bE(?!CONNREFUSED\b)[A-Z]{4,}\b/.test(msg)
			? "\n  Geofabrik refused the connection on every server it tried: it is probably limiting this machine's address (e.g. after many full downloads). Wait a few hours or days before running again, and avoid --force."
			: '';
	return msg + hint;
}

function failed(country: string, e: unknown) {
	progress.stop();
	console.error(`${country}: ${describe(e)}`);
	process.exitCode = 1;
}

// 1. Which countries need a rebuild. A failed check counts as one (the rebuild reports the problem).
const decisions: Decision[] = [];
for (const [country, levels] of await parseTargets()) {
	try {
		decisions.push(await decide(country, levels));
	} catch (e) {
		failed(country, e);
		decisions.push({ country, levels, rebuild: true, reason: `check failed: ${describe(e)}` });
	}
}
if (output) {
	const result = {
		layers: decisions
			.filter((d) => d.rebuild)
			.flatMap((d) => d.levels.map((l) => layerId(d.country, l))),
		countries: Object.fromEntries(
			decisions.map((d) => [d.country, { rebuild: d.rebuild, reason: d.reason }])
		)
	};
	await mkdir(dirname(output), { recursive: true });
	await writeFile(output, JSON.stringify(result, null, 2) + '\n');
	// The same as a Markdown table next to it (for the GitHub Actions job summary).
	const cell = (text: string) => text.replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ');
	const table = [
		'| Country | Layers | Rebuild | Why |',
		'|---|---|---|---|',
		...decisions.map(
			(d) =>
				`| ${d.country} | ${d.levels.map((l) => layerId(d.country, l)).join(', ')} | ${d.rebuild ? 'yes' : 'no'} | ${cell(d.reason)} |`
		)
	];
	await writeFile(output.replace(/(\.json)?$/, '.md'), table.join('\n') + '\n');
}
if (flags.has('--check')) {
	// The check's own failures become rebuilds for the next step, which reports them if they persist.
	process.exitCode = 0;
	process.exit();
}
const plans = decisions.flatMap((d) => (d.plan ? [d.plan] : []));

// 2. Download them (a few at a time), unless cached or given with --input.
// Countries sharing an extract (IL and PS: israel-and-palestine) download it once.
// Patched countries need nothing more.
const toDownload = new Map<string, { region: string; md5: string }>();
for (const { country, source } of input ? [] : plans) {
	if (source.kind !== 'extract' || toDownload.has(source.region)) continue;
	if (await isCached(source.region, source.md5))
		progress.log(`${country}: using the cached extract (${extractFile(source.region)})`);
	else toDownload.set(source.region, source);
}
const downloadErrors = await downloadAll([...toDownload.values()]);
if (downloadErrors.size) process.exitCode = 1;

// 3. Build and store each country's layers.
let built = 0;
for (const plan of plans) {
	if (plan.source.kind === 'extract' && downloadErrors.has(plan.source.region)) continue;
	try {
		await build(plan);
		built++;
	} catch (e) {
		failed(plan.country, e);
	}
}

// 4. The list of layers the app shows (boundaries/layers.json), when something was (re)built.
if (built) {
	try {
		const store = storeFromEnv({ explicitToken: true })!;
		const layers = await step('Blob store', store.listLayers());
		await step('Blob store', writeManifest(store, layers));
		progress.log(`Layer list for the app: ${layers.join(', ')}`);
	} catch (e) {
		failed('Layer list', e);
	}
}
