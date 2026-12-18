import { json } from '@sveltejs/kit';
import { DEFAULT_LAYERS, layerId, layerLabel } from '#lib/config.ts';
import { listBoundaryLayers } from '#lib/server/boundaries.ts';
import { triggerRefresh } from '#lib/server/boundary-refresh.ts';
import { needsRefresh, storeFromEnv, type BoundaryStore } from '#lib/server/boundary-store.ts';
import type { LayerInfo } from '#lib/types.ts';
import type { RequestHandler } from './$types';

/**
 * Boundary layers available:
 * - the local cache (data/boundaries, `pnpm data:fetch`), if there is one;
 * - else the default layers from the boundary store (Vercel Blob), refreshed in the background
 *   when missing or outdated;
 * - else the default layers, served by a live Overpass query.
 */
export const GET: RequestHandler = async ({ url }) => {
	const cached = await listBoundaryLayers();
	const store = storeFromEnv();
	let layers: LayerInfo[];
	if (cached.length) {
		layers = cached.map((l) => ({
			id: l.id,
			country: l.country,
			level: l.level,
			...layerLabel(l.country, l.level, l.name),
			features: l.features,
			version: l.version
		}));
	} else if (store) {
		layers = await Promise.all(DEFAULT_LAYERS.map((l) => fromStore(store, l, url.origin)));
	} else {
		layers = DEFAULT_LAYERS.map((l) => ({
			id: layerId(l.country, l.level),
			country: l.country,
			level: l.level,
			...layerLabel(l.country, l.level),
			features: null,
			version: 'overpass'
		}));
	}
	return json({ layers }, { headers: { 'cache-control': 'no-store' } });
};

async function fromStore(
	store: BoundaryStore,
	{ country, level }: { country: string; level: number },
	origin: string
): Promise<LayerInfo> {
	const id = layerId(country, level);
	let status = await store.getStatus(id).catch((e) => {
		console.error(`[boundaries] could not read the status of ${id}:`, e);
		return null;
	});
	if (needsRefresh(status)) {
		// Mark it first so other instances don't start the same refresh; old data stays usable.
		const marked = {
			...status,
			state: 'refreshing' as const,
			startedAt: new Date().toISOString(),
			processing: status?.processing ?? 0,
			error: undefined
		};
		if (triggerRefresh(origin, id)) {
			await store.setStatus(id, marked).catch((e) => console.warn(`[boundaries] ${id}:`, e));
			status = marked;
		} else {
			status = {
				...marked,
				state: 'error',
				error: 'Background refresh is not configured (CRON_SECRET)'
			};
		}
	}
	return {
		id,
		country,
		level,
		...layerLabel(country, level),
		features: status?.features ?? null,
		version: status?.version ?? 'pending',
		status: status?.state === 'ready' ? 'ready' : (status?.state ?? 'refreshing'),
		hasData: !!status?.dataPath,
		error: status?.state === 'error' ? status.error : undefined
	};
}
