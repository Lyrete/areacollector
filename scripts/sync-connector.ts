/**
 * Syncs activities from a connector into local files (data/tracks/<connector>/).
 *
 *   pnpm connector:sync <connector> [--since YYYY-MM-DD] [--limit N] [--force] [--recollect]
 *                                   [--progress=auto|bar|ci] [--progress-interval=10]
 *
 *   --since              list activities from this date (default: last synced activity − 7 days, or 2000-01-01)
 *   --limit N            fetch at most N new tracks (for trial runs)
 *   --force              re-fetch tracks that are already synced (with --recollect: re-collect all layers)
 *   --recollect          only collect stored tracks against boundary layers they're missing (no API calls)
 *   --progress           bar (redrawn line), ci (status line every interval), auto (default: ci when CI is set or not a TTY)
 *   --progress-interval  seconds between status lines in ci mode (default 10)
 *
 * Credentials come from .env (see .env.example).
 */
import { existsSync, readFileSync } from 'node:fs';
import { simplify, truncate } from '@turf/turf';
import type { Feature } from 'geojson';
import { collectAreas, collectPending, loadIndexedLayers } from '../src/lib/server/collection';
import { connectors, getConnector, type ActivitySummary } from '../src/lib/server/connectors';
import { HttpError, RateLimitStop } from '../src/lib/server/connectors/http';
import {
	activityPath,
	combinedPath,
	lockHolder,
	manifestPath,
	releaseLock,
	tryLock,
	writeJsonAtomic as writeJson,
	type Manifest
} from '../src/lib/server/connectors/storage';
import type { TrackCollection, TrackGeometry } from '../src/lib/types';
import { createProgress, parseProgressArgs } from './lib/progress';

// ---------- args & env ----------
const { mode, intervalSec, rest: args } = parseProgressArgs(process.argv.slice(2));
const flag = (name: string) => args.includes(`--${name}`);
const option = (name: string) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args[i + 1] : undefined;
};
const connectorId = args.find(
	(a, i) => !a.startsWith('--') && !args[i - 1]?.match(/^--(since|limit)$/)
);

const connector = connectorId ? getConnector(connectorId) : undefined;
if (!connector) {
	console.error(`Usage: pnpm connector:sync <${Object.keys(connectors).join('|')}> [options]`);
	process.exit(1);
}

if (existsSync('.env')) process.loadEnvFile('.env');
const missing = connector.env.filter((e) => e.required && !process.env[e.key]);
if (missing.length && !flag('recollect')) {
	console.error(`Missing environment variables for ${connector.name} (add them to .env):`);
	for (const e of connector.env)
		console.error(`  ${e.key}${e.required ? '' : ' (optional)'}: ${e.description}`);
	process.exit(1);
}

const limit = option('limit') ? Number(option('limit')) : Infinity;
const force = flag('force');
const progress = createProgress({ name: 'connector:sync', mode, intervalSec });

// ---------- lock ----------
// One writer per manifest: the dev server's background collector skips this connector meanwhile.
if (!tryLock(connector.id)) {
	console.error(`Another process (pid ${lockHolder(connector.id)}) is syncing ${connector.name}.`);
	process.exit(1);
}
process.on('exit', () => releaseLock(connector.id));
for (const signal of ['SIGINT', 'SIGTERM'] as const)
	process.on(signal, () => {
		progress.stop();
		process.exit(130);
	});

// ---------- manifest ----------
const mPath = manifestPath(connector.id);
const manifest: Manifest = existsSync(mPath)
	? JSON.parse(readFileSync(mPath, 'utf8'))
	: { connector: connector.id, syncedAt: null, activities: {} };

function fail(message: string): never {
	progress.stop();
	writeJson(mPath, manifest);
	console.error(`\n${message}`);
	process.exit(1);
}

function describeError(e: unknown) {
	if (e instanceof HttpError && (e.status === 401 || e.status === 403))
		return `${connector!.name} rejected the credentials (${e.status}). Check your .env.`;
	return `Sync failed: ${e instanceof Error ? e.message : e}`;
}

// ---------- boundaries for collecting ----------
// Collect against every cached layer (all countries and levels); each activity records the
// areas per layer, so later runs (or the dev server's collector) only do what's missing.
const layers = await loadIndexedLayers();
if (layers.length === 0) console.warn(`⚠ No boundaries cached: run \`pnpm data:fetch\` first.`);
else console.log(`Collecting against ${layers.map((l) => l.id).join(', ')}`);

const readTrack = (id: string) =>
	JSON.parse(readFileSync(activityPath(connector.id, id), 'utf8')) as TrackCollection;
const storedOk = () => Object.entries(manifest.activities).filter(([, a]) => a.status === 'ok');

function summary() {
	const all = Object.values(manifest.activities);
	const count = (s: string) => all.filter((a) => a.status === s).length;
	return `Stored:   ${count('ok')} tracks, ${count('no-gps')} without GPS, ${count('strava-stub')} Strava stubs, ${count('error')} errors (retried next run).`;
}

if (flag('recollect')) {
	let phaseStarted = false;
	const result = await collectPending({
		connectors: [connector.id],
		force,
		onProgress: (p) => {
			if (p.done === 0) {
				progress.phase(`Collecting areas (${p.layers.join(', ')})`, { done: 0, total: p.total });
				phaseStarted = true;
			} else progress.update({ done: p.done, total: p.total });
		}
	});
	if (phaseStarted) progress.end(`${result.processed} activities, ${result.changed} changed`);
	else console.log('Nothing to collect: every track is up to date with the cached layers.');
	if (existsSync(mPath)) Object.assign(manifest, JSON.parse(readFileSync(mPath, 'utf8')));
	console.log(summary());
	process.exit(0);
}

// ---------- sync ----------
const stats = { fetched: 0, unchanged: 0, noGps: 0, strava: 0, errors: 0 };
let stopReason: string | null = null;

const synced = Object.values(manifest.activities)
	.map((a) => a.startTime)
	.filter(Boolean)
	.sort();
const lastSynced = synced.at(-1);
const since =
	option('since') ??
	(lastSynced && !force
		? new Date(new Date(lastSynced.slice(0, 10)).getTime() - 7 * 86_400_000)
				.toISOString()
				.slice(0, 10)
		: '2000-01-01');
const until = new Date().toISOString().slice(0, 10);

// Phase 1: list everything first, so the fetch phase has a known total.
progress.phase(`Listing ${connector.name} activities ${since} → ${until}`);
const listed: ActivitySummary[] = [];
try {
	for await (const a of connector.listActivities({ oldest: since, newest: until })) {
		listed.push(a);
		progress.update({ detail: `found ${listed.length} (up to ${a.startTime.slice(0, 7)})` });
	}
} catch (e) {
	if (e instanceof RateLimitStop) fail(`Stopped while listing: ${e.message}. Run again later.`);
	fail(describeError(e));
}
progress.end(`${listed.length} activities`);

// Decide what to fetch; record listing-level skips straight away.
const todo: ActivitySummary[] = [];
for (const a of listed) {
	const existing = manifest.activities[a.id];
	if (existing && existing.status !== 'error' && !force) {
		stats.unchanged++;
	} else if (a.skip) {
		const { name, type, startTime, distance } = a;
		manifest.activities[a.id] = {
			name,
			type,
			startTime,
			distance,
			status: a.skip,
			boundaryIds: []
		};
		if (a.skip === 'strava-stub') stats.strava++;
		else stats.noGps++;
	} else {
		todo.push(a);
	}
}
if (todo.length > limit) {
	todo.length = limit;
	stopReason = `--limit ${limit} reached`;
}

// Phase 2: fetch tracks.
if (todo.length) {
	progress.phase('Fetching tracks', { done: 0, total: todo.length });
	try {
		for (const [i, a] of todo.entries()) {
			const base = { name: a.name, type: a.type, startTime: a.startTime, distance: a.distance };
			try {
				const lines = await connector.fetchTrack(a);
				if (!lines) {
					manifest.activities[a.id] = { ...base, status: 'no-gps', boundaryIds: [] };
					stats.noGps++;
				} else {
					for (const f of lines.features) f.properties = { id: a.id, ...base };
					writeJson(activityPath(connector.id, a.id), lines);
					manifest.activities[a.id] = {
						...base,
						status: 'ok',
						...collectAreas(lines, undefined, layers)
					};
					stats.fetched++;
				}
			} catch (e) {
				if (e instanceof RateLimitStop) throw e;
				manifest.activities[a.id] = {
					...base,
					status: 'error',
					boundaryIds: [],
					error: String(e)
				};
				stats.errors++;
				if (e instanceof HttpError && (e.status === 401 || e.status === 403)) throw e;
			}

			const remaining = connector.rateLimitRemaining?.();
			progress.update({
				done: i + 1,
				detail: [
					`${a.startTime.slice(0, 10)} ${a.name}`.trim().slice(0, 40),
					remaining != null ? `${remaining} requests left` : null
				]
					.filter(Boolean)
					.join(' · ')
			});
			if ((i + 1) % 25 === 0) writeJson(mPath, manifest);
		}
		progress.end(`${stats.fetched} tracks`);
	} catch (e) {
		if (!(e instanceof RateLimitStop)) fail(describeError(e));
		progress.stop();
		stopReason = e.message;
	}
}
manifest.syncedAt = new Date().toISOString();

writeJson(mPath, manifest);

// Phase 3: combined (simplified) lines for drawing.
const ok = storedOk();
progress.phase('Building combined lines', { done: 0, total: ok.length });
const combined: Feature<TrackGeometry>[] = [];
for (const [i, [id, entry]] of ok.entries()) {
	for (const f of readTrack(id).features) {
		const g = truncate(simplify(f, { tolerance: 0.0001 }), { precision: 5 });
		combined.push({
			type: 'Feature',
			properties: { id: `${connector.id}:${id}`, type: entry.type },
			geometry: g.geometry
		});
	}
	progress.update({ done: i + 1 });
}
writeJson(combinedPath(connector.id), { type: 'FeatureCollection', features: combined });
progress.end(`${combined.length} lines`);

// ---------- summary ----------
console.log(
	[
		`This run: ${stats.fetched} fetched, ${stats.unchanged} already synced, ${stats.noGps} without GPS, ${stats.strava} Strava stubs, ${stats.errors} errors.`,
		summary(),
		stopReason ? `Stopped early: ${stopReason}. Run again to continue.` : null
	]
		.filter(Boolean)
		.join('\n')
);
