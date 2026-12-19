import { error } from '@sveltejs/kit';
import { readFile } from 'node:fs/promises';
import {
	BoundaryParamError,
	boundaryPath,
	fetchBoundaries,
	parseParams
} from '#lib/server/boundaries.ts';
import { layerId, DEFAULT_LAYERS } from '#lib/config.ts';
import { isGzipped, storeFromEnv } from '#lib/server/boundary-store.ts';
import type { RequestHandler } from './$types';

// Overpass queries for a whole country can take a while.
export const config = { maxDuration: 300 };

const CACHE_HEADERS = {
	'content-type': 'application/geo+json',
	// Boundaries rarely change: let the CDN keep them for a week.
	'cache-control': 'public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400'
};

export const GET: RequestHandler = async ({ params, url }) => {
	let country: string, level: number;
	try {
		({ country, level } = parseParams(params.country, params.level));
	} catch (e) {
		if (e instanceof BoundaryParamError) error(400, e.message);
		throw e;
	}

	// Local dev: use the file written by `pnpm data:fetch`, if present.
	const file = boundaryPath(country, level);
	try {
		const body = await readFile(file);
		return new Response(body, { headers: { ...CACHE_HEADERS, 'x-boundary-source': 'file' } });
	} catch {
		// Not cached locally (e.g. on Vercel).
	}

	// The boundary store (Vercel Blob): default layers (refreshed in the background) and any other
	// layer uploaded there.
	const store = storeFromEnv();
	const isDefault = DEFAULT_LAYERS.some((l) => l.country === country && l.level === level);
	const status = store
		? await store.getStatus(layerId(country, level)).catch((e) => {
				// Default layers can't do without it; others still have Overpass.
				if (isDefault) throw e;
				console.warn(`[boundaries] could not read the status of ${layerId(country, level)}:`, e);
				return null;
			})
		: null;
	if (store && (isDefault || status?.dataPath)) {
		const body = status?.dataPath ? await store.readData(status.dataPath) : null;
		if (body) {
			// Each refresh gets a new version, so a URL naming the current one never changes.
			const current = url.searchParams.get('v') === status?.version;
			// Gzipped TopoJSON goes out as stored (streamed, so even large layers fit; see
			// MAX_LAYER_BYTES); every browser decodes gzip. Older layers are plain GeoJSON.
			const gzipped = isGzipped(status!.dataPath!);
			return new Response(body, {
				headers: {
					...(gzipped
						? {
								'content-type': 'application/json',
								'content-encoding': 'gzip',
								vary: 'accept-encoding'
							}
						: { 'content-type': 'application/geo+json' }),
					'cache-control': current
						? 'public, max-age=31536000, s-maxage=31536000, immutable'
						: 'public, max-age=60, s-maxage=60',
					'x-boundary-source': 'store'
				}
			});
		}
		return new Response(JSON.stringify({ status: status?.state ?? 'refreshing' }), {
			status: 503,
			headers: {
				'content-type': 'application/json',
				'retry-after': '10',
				'cache-control': 'no-store'
			}
		});
	}

	// Anything else: a live Overpass query.

	try {
		const fc = await fetchBoundaries(country, level, {
			// Stay inside maxDuration (300 s) so we can still answer with a 502.
			deadline: Date.now() + 270_000,
			onRetry: (err, attempt, delayMs) =>
				console.warn(`Overpass attempt ${attempt - 1} failed, retrying in ${delayMs} ms:`, err)
		});
		return new Response(JSON.stringify(fc), {
			headers: { ...CACHE_HEADERS, 'x-boundary-source': 'overpass' }
		});
	} catch (e) {
		console.error('Failed to fetch boundaries', e);
		error(502, 'Could not fetch boundary data from Overpass');
	}
};
