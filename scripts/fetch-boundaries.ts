/**
 * Fetches administrative boundaries from Overpass into the local (gitignored) cache.
 *
 *   pnpm data:fetch [COUNTRY] [LEVEL[,LEVEL…]] [--force] [--progress=auto|bar|ci] [--progress-interval=10]
 *   pnpm data:fetch FI 8
 *   pnpm data:fetch SE 4,7,8             several levels of a country: one batched Overpass query
 *   pnpm data:fetch FI 8 --reprocess     rebuild from the saved raw response (no Overpass query)
 *   pnpm data:fetch --all --force        re-fetch every cached layer (one query per country)
 *   pnpm data:fetch --all --reprocess    rebuild every layer that has a saved raw response
 *   pnpm data:fetch SE --all --force     …only one country's layers
 *
 * Output: data/boundaries/<COUNTRY>/<LEVEL>.geojson (simplified for rendering)
 *         data/boundaries/<COUNTRY>/<LEVEL>.meta.json (layer name, derived from Wikidata / OSM tags)
 *         data/raw/<COUNTRY>/<LEVEL>.osm.json.gz (the raw Overpass response)
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
	boundaryPath,
	fetchOsm,
	metaPath,
	parseParams,
	processOsm,
	RAW_DIR,
	rawPath,
	splitByLevel,
	BOUNDARIES_DIR,
	type BoundaryProgress
} from '../src/lib/server/boundaries';
import { deriveLayerName } from '../src/lib/server/layer-names';
import { createProgress, formatBytes, formatDuration, parseProgressArgs } from './lib/progress';

const { mode, intervalSec, rest: args } = parseProgressArgs(process.argv.slice(2));
const force = args.includes('--force');
const reprocess = args.includes('--reprocess');
const all = args.includes('--all');
const positional = args.filter((a) => !a.startsWith('--'));

const progress = createProgress({ name: 'data:fetch', mode, intervalSec });
const ATTEMPTS = 5;
const BATCH_ATTEMPTS = 3;
let attempts = ATTEMPTS; // shown in the query progress line
let current: BoundaryProgress['phase'] | null = null;

function onProgress(e: BoundaryProgress, label: string) {
	if (e.phase !== current) {
		if (current && current !== 'query') progress.end();
		current = e.phase;
		if (e.phase === 'query') {
			progress.phase(`Waiting for Overpass (${label})`, {
				detail: e.attempt > 1 ? `attempt ${e.attempt}/${attempts}` : undefined
			});
		} else if (e.phase === 'download') {
			progress.end('response started');
			progress.phase('Downloading');
		} else if (e.phase === 'convert') {
			progress.phase(`Converting OSM data (${label})`);
		} else {
			progress.phase('Simplifying shared borders');
		}
	}
	if (e.phase === 'download') {
		progress.update(
			e.total ? { done: e.bytes, total: e.total, unit: 'bytes' } : { detail: formatBytes(e.bytes) }
		);
	} else if (e.phase === 'simplify') {
		progress.update({ done: e.done, total: e.total });
	}
}

function writeAtomic(file: string, data: string | Buffer) {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file + '.tmp', data);
	renameSync(file + '.tmp', file);
}

/** Simplifies raw Overpass JSON, names the layer and writes the boundary + meta files. */
async function build(osm: unknown, country: string, level: number, t0: number) {
	const label = `${country} admin_level=${level}`;
	const { collection: fc, tagTally } = processOsm(osm, country, level, {
		onProgress: (e) => onProgress(e, label)
	});
	progress.end(`${fc.features.length} features`);
	current = null;

	if (fc.features.length === 0) {
		console.warn(
			`⚠ Overpass returned no ${label} boundaries; nothing written.\n` +
				'  That level may not exist in this country, see\n' +
				'  https://wiki.openstreetmap.org/wiki/Tag:boundary=administrative#admin_level'
		);
		return;
	}
	progress.phase('Naming the layer');
	const name = await deriveLayerName(fc.features, country, tagTally, {
		warn: (message) => progress.log(message)
	});
	progress.end(name?.label ?? 'no name found');
	current = null;
	if (name) {
		// Written before the geojson, so the server's watcher sees the final state.
		writeAtomic(
			metaPath(country, level),
			JSON.stringify({ ...name, derivedAt: new Date().toISOString() })
		);
		const from =
			name.source === 'wikidata'
				? `Wikidata ${name.class.id} "${name.class.label}"`
				: `OSM tag "${name.class.label}"`;
		console.log(`Name: ${name.label} (${from})`);
	} else {
		console.log(
			`No name found in Wikidata or OSM tags${existsSync(metaPath(country, level)) ? '; keeping the existing name' : `; the app shows "Level ${level}" unless config.ts has a label`}.`
		);
	}

	const file = boundaryPath(country, level);
	writeAtomic(file, JSON.stringify(fc));
	console.log(
		`Wrote ${fc.features.length} features (${formatBytes(statSync(file).size)}) to ${file} in ${formatDuration(Date.now() - t0)}`
	);
}

function readRaw(country: string, level: number) {
	return JSON.parse(gunzipSync(readFileSync(rawPath(country, level))).toString('utf8')) as unknown;
}

type Target = { country: string; level: number };

/** Layers found in a cache dir laid out as <CC>/<level><suffix>. */
function layersIn(dir: string, pattern: RegExp): Target[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((cc) => /^[A-Z]{2}$/.test(cc))
		.flatMap((cc) =>
			readdirSync(resolve(dir, cc))
				.map((name) => pattern.exec(name))
				.filter((m) => m !== null)
				.map((m) => ({ country: cc, level: Number(m[1]) }))
		);
}

const rawLayers = () => layersIn(RAW_DIR, /^(\d+)\.osm\.json\.gz$/);

/** Every layer that has a boundary file or a raw response. */
function cachedLayers() {
	const seen = new Map<string, Target>();
	for (const t of [...layersIn(BOUNDARIES_DIR, /^(\d+)\.geojson$/), ...rawLayers()])
		seen.set(`${t.country}-${t.level}`, t);
	return [...seen.values()].sort((a, b) => a.country.localeCompare(b.country) || a.level - b.level);
}

/** Targets from the command line: [COUNTRY] [LEVEL[,LEVEL…]] or --all [COUNTRY]. */
function parseTargets(): Target[] {
	if (all) {
		const country = positional[0]?.toUpperCase();
		const layers = reprocess ? rawLayers() : cachedLayers();
		return country ? layers.filter((l) => l.country === country) : layers;
	}
	const country = positional[0] ?? 'FI';
	return (positional[1] ?? '8').split(',').map((level) => parseParams(country, level));
}

/** Queries Overpass with progress and retry reporting. */
function fetchWithProgress(country: string, levels: number[]) {
	const label = `${country} admin_level=${levels.join(',')}`;
	// A batched query falls back to single-level ones, so give up on it sooner.
	attempts = levels.length > 1 ? BATCH_ATTEMPTS : ATTEMPTS;
	return fetchOsm(country, levels, {
		attempts,
		onProgress: (e) => onProgress(e, label),
		onRetry: (err, attempt, delayMs) => {
			progress.stop();
			current = null;
			const reason = err instanceof Error ? err.message.split('\n')[0].slice(0, 120) : String(err);
			progress.log(
				`⚠ ${reason}\n  retrying in ${formatDuration(delayMs)} (attempt ${attempt}/${attempts})…`
			);
			progress.phase(`Waiting before attempt ${attempt}/${attempts}`, {
				detail: `retry in ${formatDuration(delayMs)}`
			});
		}
	});
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function fetchCountry(country: string, levels: number[]) {
	const t0 = Date.now();
	let parts: Map<number, { osm: unknown; text: string }>;
	if (levels.length === 1) {
		const { text, osm } = await fetchWithProgress(country, levels);
		parts = new Map([[levels[0], { text, osm }]]);
	} else {
		try {
			parts = splitByLevel((await fetchWithProgress(country, levels)).osm, levels);
		} catch (e) {
			// A big combined query can hit Overpass limits where the single ones wouldn't.
			progress.stop();
			current = null;
			progress.log(
				`⚠ Batched query for ${country} failed (${errorMessage(e).split('\n')[0].slice(0, 120)}); fetching levels one at a time.`
			);
			for (const level of levels) await fetchCountry(country, [level]);
			return;
		}
	}
	for (const [level, { text, osm }] of parts) {
		writeAtomic(rawPath(country, level), gzipSync(text));
		await build(osm, country, level, t0);
	}
}

let failed = 0;
try {
	if (all && !force && !reprocess) {
		console.error(
			'--all needs --force (re-fetch from Overpass) or --reprocess (rebuild from raw).'
		);
		process.exit(1);
	}
	const targets = parseTargets();
	if (all && targets.length === 0)
		console.log(`No cached layers in ${reprocess ? RAW_DIR : `${BOUNDARIES_DIR} or ${RAW_DIR}`}.`);
	else if (all)
		console.log(
			`${reprocess ? 'Reprocessing' : 'Re-fetching'} ${targets.length} layer${targets.length === 1 ? '' : 's'}: ${targets.map((t) => `${t.country}-${t.level}`).join(', ')}`
		);

	if (reprocess) {
		for (const { country, level } of targets) {
			if (!existsSync(rawPath(country, level))) {
				console.error(
					`No raw response for ${country} ${level} (${rawPath(country, level)}).\n` +
						`Fetch it once with: pnpm data:fetch ${country} ${level} --force`
				);
				failed++;
				continue;
			}
			await build(readRaw(country, level), country, level, Date.now());
		}
	} else {
		// One Overpass query per country, covering all its requested levels.
		const byCountry = new Map<string, number[]>();
		for (const { country, level } of targets) {
			const file = boundaryPath(country, level);
			if (existsSync(file) && !force) {
				console.log(
					`${file} already exists, skipping (use --force to re-fetch, --reprocess to rebuild from the raw response).`
				);
				continue;
			}
			byCountry.set(country, [...(byCountry.get(country) ?? []), level]);
		}
		for (const [country, levels] of byCountry) {
			try {
				await fetchCountry(country, levels);
			} catch (e) {
				progress.stop();
				current = null;
				console.error(`Failed to fetch ${country} ${levels.join(',')}: ${errorMessage(e)}`);
				failed++;
			}
		}
	}
} catch (e) {
	progress.stop();
	console.error(`Failed to fetch boundaries: ${errorMessage(e)}`);
	process.exit(1);
}
if (failed) process.exitCode = 1;
