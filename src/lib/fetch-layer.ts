import { bbox } from '@turf/turf';
import { decodeBoundaries } from './boundary-format';
import type { BoundaryCollection, LayerArea } from './types';

/** A layer's data, fetched and decoded. */
export async function fetchLayer(url: string): Promise<BoundaryCollection> {
	const get = async (cache: RequestCache) => {
		const res = await fetch(url, { cache });
		if (!res.ok)
			throw Object.assign(new Error(`${res.status} ${await res.text()}`), { http: true });
		return decodeBoundaries(await res.json());
	};
	// A versioned URL is cached for a year (immutable), so a bad copy (e.g. one fetched while a
	// deployment was changing the format) would stick: if it doesn't parse, fetch it once more past
	// the browser's cache, which also replaces the cached copy.
	return get('default').catch((e) => {
		if ((e as { http?: boolean }).http) throw e;
		return get('reload');
	});
}

/** The layer's areas without their geometry (each with its bounding box, for zooming to it). */
export function areasOf(fc: BoundaryCollection): LayerArea[] {
	return fc.features.map((f) => ({
		properties: f.properties,
		bbox: bbox(f) as LayerArea['bbox']
	}));
}
