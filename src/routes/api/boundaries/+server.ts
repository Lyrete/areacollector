import { json } from '@sveltejs/kit';
import { DEFAULT_LAYERS, layerId, layerLabel } from '#lib/config.ts';
import { listBoundaryLayers } from '#lib/server/boundaries.ts';
import type { LayerInfo } from '#lib/types.ts';
import type { RequestHandler } from './$types';

/** Boundary layers available: the local cache, or the defaults when nothing is cached (e.g. on Vercel). */
export const GET: RequestHandler = async () => {
	const cached = await listBoundaryLayers();
	const source: {
		country: string;
		level: number;
		features: number | null;
		version: string;
		name?: { label: string; unit: string };
	}[] = cached.length
		? cached
		: DEFAULT_LAYERS.map((l) => ({ ...l, features: null, version: 'overpass' }));
	const layers: LayerInfo[] = source.map((l) => ({
		id: layerId(l.country, l.level),
		country: l.country,
		level: l.level,
		...layerLabel(l.country, l.level, l.name),
		features: l.features,
		version: l.version
	}));
	return json({ layers }, { headers: { 'cache-control': 'no-store' } });
};
