import { error } from '@sveltejs/kit';
import { readFile } from 'node:fs/promises';
import { DEFAULT_LAYERS } from '#lib/config.ts';
import {
	BoundaryParamError,
	boundaryPath,
	fetchBoundaries,
	parseParams
} from '#lib/server/boundaries.ts';
import type { EntryGenerator, RequestHandler } from './$types';

// The default layers are built once per deploy and served as static files from the CDN, so nobody
// waits for Overpass. Any other layer still goes through the live handler below. If Overpass fails
// during the build, the build fails (rather than deploying without boundaries).
export const prerender = 'auto';
export const entries: EntryGenerator = () =>
	DEFAULT_LAYERS.map((l) => ({ country: l.country, level: String(l.level) }));

// Overpass queries for a whole country can take a while.
export const config = { maxDuration: 300 };

const CACHE_HEADERS = {
	'content-type': 'application/geo+json',
	// Boundaries rarely change: let the CDN keep them for a week.
	'cache-control': 'public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400'
};

export const GET: RequestHandler = async ({ params }) => {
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
		// Not cached locally (e.g. on Vercel): fall through to Overpass.
	}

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
