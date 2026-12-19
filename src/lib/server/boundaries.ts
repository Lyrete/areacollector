import { readdir, readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import osmtogeojson from 'osmtogeojson';
import { truncate } from '@turf/turf';
import { feature as topoFeature } from 'topojson-client';
import { topology } from 'topojson-server';
import { presimplify, simplify as topoSimplify } from 'topojson-simplify';
import type { Objects, Topology } from 'topojson-specification';
import type { FeatureCollection, MultiPolygon, Polygon, Position } from 'geojson';
import type { BoundaryCollection, BoundaryFeature } from '../types';
import { DATA_DIR } from './paths';
import { RetryableError, withRetry, type RetryOptions } from './retry';

export type { BoundaryCollection, BoundaryFeature };

export const DEFAULT_OVERPASS_URL = 'https://overpass.private.coffee/api/interpreter/';

export class BoundaryParamError extends Error {}

/** Validates params that may come from a URL. Returns normalised values. */
export function parseParams(country: string, level: string | number) {
	const cc = String(country).toUpperCase();
	const lvl = Number(level);
	if (!/^[A-Z]{2}$/.test(cc)) throw new BoundaryParamError(`Invalid country code: ${country}`);
	if (!Number.isInteger(lvl) || lvl < 2 || lvl > 11)
		throw new BoundaryParamError(`Invalid admin level: ${level}`);
	return { country: cc, level: lvl };
}

/** Overpass query for one or more admin levels of a country (several levels = one batched query). */
export function buildQuery(country: string, levels: number | number[]) {
	const list = [levels].flat();
	const filter =
		list.length === 1 ? `["admin_level"="${list[0]}"]` : `["admin_level"~"^(${list.join('|')})$"]`;
	// A batched query returns more data, so give the server more time.
	const timeout = Math.min(180 * list.length, 900);
	return `[out:json][timeout:${timeout}];
area["ISO3166-1"="${country}"][admin_level=2]->.c;
rel(area.c)["boundary"="administrative"]${filter};
out geom;`;
}

/**
 * Splits a batched Overpass response into one response per admin level, each shaped like a
 * single-level response (so it can be saved as that level's raw file).
 */
export function splitByLevel(
	osm: unknown,
	levels: number[]
): Map<number, { osm: unknown; text: string }> {
	const { elements = [], ...rest } = osm as {
		elements?: { tags?: Record<string, string> }[];
	};
	const out = new Map<number, { osm: unknown; text: string }>();
	for (const level of levels) {
		const part = {
			...rest,
			elements: elements.filter((e) => e.tags?.admin_level === String(level))
		};
		out.set(level, { osm: part, text: JSON.stringify(part) });
	}
	return out;
}

/** Local (gitignored) boundary cache, laid out as <COUNTRY>/<LEVEL>.geojson. */
export const BOUNDARIES_DIR = resolve(DATA_DIR, 'boundaries');

/** Raw Overpass responses, kept so boundaries can be reprocessed without re-querying. */
export const RAW_DIR = resolve(DATA_DIR, 'raw');

export const rawPath = (country: string, level: number) =>
	resolve(RAW_DIR, country, `${level}.osm.json.gz`);

export function boundaryPath(country: string, level: number) {
	return resolve(BOUNDARIES_DIR, country, `${level}.geojson`);
}

/** Derived layer name and other metadata, written by `data:fetch` next to the layer. */
export const metaPath = (country: string, level: number) =>
	resolve(BOUNDARIES_DIR, country, `${level}.meta.json`);

/** Reads a layer's meta file (see layer-names.ts), if any. */
async function readMeta(country: string, level: number) {
	try {
		const meta = JSON.parse(await readFile(metaPath(country, level), 'utf8'));
		return typeof meta?.label === 'string' && typeof meta?.unit === 'string'
			? { label: meta.label as string, unit: meta.unit as string }
			: null;
	} catch {
		return null;
	}
}

export type CachedLayer = {
	/** e.g. "FI-8" */
	id: string;
	/** Changes whenever the file is rewritten (e.g. re-fetched). */
	version: string;
	country: string;
	level: number;
	file: string;
	features: number;
	bytes: number;
	/** Derived name from the meta file, if present. */
	name?: { label: string; unit: string };
};

const featureCounts = new Map<string, { mtimeMs: number; features: number }>();

/** Lists the boundary layers cached locally (data/boundaries/<CC>/<level>.geojson). */
export async function listBoundaryLayers(): Promise<CachedLayer[]> {
	const layers: CachedLayer[] = [];
	let countries: string[];
	try {
		countries = (await readdir(BOUNDARIES_DIR, { withFileTypes: true }))
			.filter((d) => d.isDirectory() && /^[A-Z]{2}$/.test(d.name))
			.map((d) => d.name);
	} catch {
		return [];
	}
	for (const country of countries.sort()) {
		for (const name of await readdir(resolve(BOUNDARIES_DIR, country))) {
			const m = /^(\d+)\.geojson$/.exec(name);
			if (!m) continue;
			const level = Number(m[1]);
			const file = boundaryPath(country, level);
			const st = await stat(file);
			let cached = featureCounts.get(file);
			if (!cached || cached.mtimeMs !== st.mtimeMs) {
				try {
					const fc = JSON.parse(await readFile(file, 'utf8')) as { features: unknown[] };
					cached = { mtimeMs: st.mtimeMs, features: fc.features.length };
					featureCounts.set(file, cached);
				} catch {
					continue; // being written right now (or broken): list it once it parses
				}
			}
			// Nothing to draw or collect (e.g. an admin level the country doesn't use).
			if (cached.features === 0) continue;
			layers.push({
				id: `${country}-${level}`,
				version: `${Math.round(st.mtimeMs)}-${st.size}`,
				country,
				level,
				file,
				features: cached.features,
				bytes: st.size,
				name: (await readMeta(country, level)) ?? undefined
			});
		}
	}
	return layers.sort((a, b) => a.country.localeCompare(b.country) || a.level - b.level);
}

export type BoundaryProgress =
	| { phase: 'query'; attempt: number }
	| { phase: 'download'; bytes: number; total?: number }
	| { phase: 'convert' }
	| { phase: 'simplify'; done: number; total: number };

type FetchOptions = {
	overpassUrl?: string;
	signal?: AbortSignal;
	onProgress?: (e: BoundaryProgress) => void;
} & Pick<RetryOptions, 'attempts' | 'baseDelayMs' | 'deadline' | 'onRetry'>;

/** HTTP statuses Overpass uses when it is busy or overloaded. */
const RETRY_STATUSES = new Set([429, 502, 503, 504]);

const decodeEntities = (s: string) =>
	s
		.replace(/&quot;/g, '"')
		.replace(/&#0?39;|&apos;/g, "'")
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&nbsp;/g, ' ')
		.replace(/&amp;/g, '&');
const plainText = (html: string) =>
	decodeEntities(html.replace(/<[^>]*>/g, ' '))
		.replace(/\s+/g, ' ')
		.trim();

/**
 * The error message in an Overpass HTML/XML response (servers answer errors with markup,
 * sometimes with status 200), or null if the body isn't markup.
 */
export function overpassError(text: string): string | null {
	const body = text.trimStart();
	if (!body.startsWith('<')) return null;
	// Stock Overpass: <p><strong style="color:#FF0000">Error</strong>: runtime error: …</p>
	const errors = [...body.matchAll(/<strong[^>]*>\s*Error\s*<\/strong>\s*:?([\s\S]*?)<\/p>/gi)].map(
		(m) => plainText(m[1])
	);
	// XML output format: <remark> runtime error: … </remark>
	const remarks = [...body.matchAll(/<remark>([\s\S]*?)<\/remark>/gi)].map((m) => plainText(m[1]));
	let message = [...errors, ...remarks].filter(Boolean).join(' ');
	if (!message) {
		const title = plainText(body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
		const content = plainText(
			(body.match(/<body[^>]*>([\s\S]*?)(<\/body>|$)/i)?.[1] ?? body).replace(
				/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi,
				''
			)
		);
		message = title && !content.startsWith(title) ? `${title}: ${content}` : content || title;
	}
	return (message || 'empty error page').slice(0, 300);
}

/** Errors worth retrying: timeouts, rate limits and server load (not e.g. query syntax errors). */
export const isTransientOverpassError = (message: string) =>
	/timed out|timeout|rate_limited|too busy|\bload\b|dispatcher|out of memory|try again|capacity/i.test(
		message
	);

/** Queries Overpass for a country's boundaries at one or more admin levels. Returns the raw response. */
export async function fetchOsm(
	country: string,
	level: number | number[],
	{ overpassUrl, signal, onProgress, ...retry }: FetchOptions = {}
): Promise<{ text: string; osm: unknown }> {
	const url = overpassUrl ?? process.env.OVERPASS_URL ?? DEFAULT_OVERPASS_URL;
	const body = new URLSearchParams({ data: buildQuery(country, level) });

	return withRetry(
		async (attempt) => {
			onProgress?.({ phase: 'query', attempt });
			let res: Response;
			try {
				res = await fetch(url, {
					method: 'POST',
					headers: {
						'Content-Type': 'application/x-www-form-urlencoded',
						'User-Agent': 'areacollector/0.1'
					},
					body,
					signal
				});
			} catch (e) {
				if (signal?.aborted) throw e;
				// Network failure (connection reset, DNS, …)
				throw new RetryableError(`Could not reach Overpass: ${e instanceof Error ? e.message : e}`);
			}

			if (!res.ok) {
				const text = await res.text();
				const message = `Overpass responded ${res.status}: ${overpassError(text) ?? text.slice(0, 300)}`;
				if (!RETRY_STATUSES.has(res.status)) throw new Error(message);
				const retryAfter = Number(res.headers.get('retry-after'));
				throw new RetryableError(
					message,
					res.status,
					Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined
				);
			}

			const text = await readBody(res, onProgress);
			// Error pages can come with status 200 too.
			const pageError = overpassError(text);
			if (pageError) {
				const message = `Overpass error: ${pageError}`;
				if (isTransientOverpassError(pageError)) throw new RetryableError(message, res.status);
				throw new Error(message);
			}
			let osm: { remark?: string };
			try {
				osm = JSON.parse(text);
			} catch {
				// Most likely a cut-off response.
				throw new RetryableError(
					`Overpass returned an unreadable response: ${text.slice(0, 200) || '(empty body)'}`,
					res.status
				);
			}
			// A query that hits its timeout can still return 200, with partial data and a remark.
			if (osm.remark?.includes('runtime error')) {
				throw new RetryableError(`Overpass ${osm.remark}`, res.status);
			}
			return { text, osm };
		},
		{ ...retry, signal }
	);
}

/** Fetches and processes boundaries (used by the live Overpass fallback endpoint). */
export async function fetchBoundaries(
	country: string,
	level: number,
	opts: FetchOptions & { minArea?: number } = {}
): Promise<BoundaryCollection> {
	const { osm } = await fetchOsm(country, level, opts);
	return toBoundaryCollection(osm, country, level, opts);
}

/** Reads the response body as text, reporting downloaded bytes if anyone is listening. */
async function readBody(res: Response, onProgress?: (e: BoundaryProgress) => void) {
	if (!onProgress || !res.body) return res.text();
	// content-length is the compressed size when the body is encoded, so only trust it otherwise.
	const length = Number(res.headers.get('content-length'));
	const total = !res.headers.get('content-encoding') && length > 0 ? length : undefined;
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	let bytes = 0;
	onProgress({ phase: 'download', bytes, total });
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		bytes += value.byteLength;
		text += decoder.decode(value, { stream: true });
		onProgress({ phase: 'download', bytes, total });
	}
	return text + decoder.decode();
}

/**
 * Visvalingam threshold (triangle area in square degrees) for rendering-quality boundaries.
 * Calibrated to keep about as many vertices as the earlier Douglas–Peucker tolerance of 0.001°.
 */
export const DEFAULT_MIN_AREA = 4e-6;

type Rings = Position[][];

/** Converts Overpass JSON (`out geom`) into simplified, normalised boundary GeoJSON. */
export function toBoundaryCollection(
	osm: unknown,
	country: string,
	level: number,
	opts: { minArea?: number; onProgress?: (e: BoundaryProgress) => void } = {}
): BoundaryCollection {
	return processOsm(osm, country, level, opts).collection;
}

/** Counts of `border_type` / `designation` values, hints for naming the layer. */
export type TagTally = Record<string, number>;

/** A boundary relation with its assembled geometry, from any source (Overpass, an OSM extract). */
export type RawBoundary = {
	relationId: string | number;
	tags: Record<string, string | undefined>;
	geometry: Polygon | MultiPolygon;
};

type BuildOptions = { minArea?: number; onProgress?: (e: BoundaryProgress) => void };

/** Like toBoundaryCollection, plus the OSM tag hints used to name the layer. */
export function processOsm(
	osm: unknown,
	country: string,
	level: number,
	opts: BuildOptions = {}
): { collection: BoundaryCollection; tagTally: TagTally } {
	opts.onProgress?.({ phase: 'convert' });
	const raw: RawBoundary[] = [];
	for (const f of (osmtogeojson(osm) as FeatureCollection).features) {
		const g = f.geometry;
		if (!g || (g.type !== 'Polygon' && g.type !== 'MultiPolygon')) continue;
		const p = (f.properties ?? {}) as Record<string, unknown>;
		const osmId = String(f.id ?? p.id ?? '');
		if (!osmId.startsWith('relation/')) continue;
		raw.push({
			relationId: osmId.slice('relation/'.length),
			tags: (p.tags ?? p) as Record<string, string | undefined>,
			geometry: g
		});
	}
	return buildBoundaries(raw, country, level, opts);
}

/**
 * Turns boundary relations into the app's simplified, normalised boundary GeoJSON (one admin level),
 * plus the OSM tag hints used to name the layer.
 */
export function buildBoundaries(
	raw: RawBoundary[],
	country: string,
	level: number,
	{ minArea = DEFAULT_MIN_AREA, onProgress }: BuildOptions = {}
): { collection: BoundaryCollection; tagTally: TagTally } {
	const features: BoundaryFeature[] = [];
	const tagTally: TagTally = {};

	for (const { relationId, tags, geometry } of raw) {
		if (tags.admin_level !== String(level)) continue;
		const hint = tags.border_type ?? tags.designation;
		if (hint) tagTally[hint] = (tagTally[hint] ?? 0) + 1;

		features.push({
			type: 'Feature',
			properties: {
				id: `r${relationId}`,
				name: tags.name ?? tags['name:en'] ?? `relation/${relationId}`,
				name_sv: tags['name:sv'],
				name_en: tags['name:en'],
				ref: tags.ref,
				wikidata: /^Q\d+$/.test(tags.wikidata ?? '') ? tags.wikidata : undefined,
				level,
				country
			},
			geometry
		});
	}

	return {
		collection: {
			type: 'FeatureCollection',
			features: simplifyShared(features, minArea, onProgress)
		},
		tagTally
	};
}

/**
 * Simplifies boundaries as a topology: borders shared by neighbours (identical OSM ways) become
 * one arc that is simplified once, so neighbours never overlap or leave gaps.
 */
function simplifyShared(
	features: BoundaryFeature[],
	minArea: number,
	onProgress?: (e: BoundaryProgress) => void
): BoundaryFeature[] {
	const total = 3;
	onProgress?.({ phase: 'simplify', done: 0, total });
	// No quantization: shared OSM nodes have identical coordinates, which is what links the arcs.
	const collection: FeatureCollection = { type: 'FeatureCollection', features };
	const topo = topology({ b: collection }) as unknown as Topology<Objects<object>>;
	onProgress?.({ phase: 'simplify', done: 1, total });
	const simplified = topoSimplify(presimplify(topo), minArea);
	onProgress?.({ phase: 'simplify', done: 2, total });
	const out = topoFeature(simplified, simplified.objects.b) as unknown as FeatureCollection<
		Polygon | MultiPolygon
	>;

	const result = out.features.map((f, i) => {
		const original = features[i].geometry;
		// A ring that is a single unshared arc (an island, an exclave) can collapse; it borders
		// nothing, so restoring it from the original can't overlap a neighbour.
		const fix = (rings: Rings, originalRings: Rings): Rings =>
			rings.map((ring, r) => (ring.length < 4 ? originalRings[r] : ring));
		const geometry: Polygon | MultiPolygon =
			f.geometry.type === 'Polygon'
				? {
						type: 'Polygon',
						coordinates: fix(f.geometry.coordinates, original.coordinates as Rings)
					}
				: {
						type: 'MultiPolygon',
						coordinates: f.geometry.coordinates.map((poly, k) =>
							fix(poly, (original.coordinates as Rings[])[k])
						)
					};
		return truncate(
			{ type: 'Feature', properties: features[i].properties, geometry },
			{ precision: 5, mutate: true }
		) as BoundaryFeature;
	});
	onProgress?.({ phase: 'simplify', done: total, total });
	return result;
}
