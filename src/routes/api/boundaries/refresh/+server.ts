import { error, json } from '@sveltejs/kit';
import { DEFAULT_LAYERS, layerId } from '#lib/config.ts';
import { defaultLayerIds, refreshLayer, triggerRefresh } from '#lib/server/boundary-refresh.ts';
import { needsRefresh, storeFromEnv } from '#lib/server/boundary-store.ts';
import type { RequestHandler } from './$types';

// One layer's Overpass query and upload per invocation.
export const config = { maxDuration: 300 };

function authorize(request: Request) {
	const secret = process.env.CRON_SECRET;
	if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`)
		error(401, 'Unauthorized');
}

/**
 * ?layer=FI-8: refresh that layer here and now.
 * No layer (the weekly cron): start a separate refresh per default layer that needs one, each with
 * its own time budget.
 */
async function handle(request: Request, url: URL) {
	authorize(request);
	const store = storeFromEnv();
	if (!store) error(501, 'No boundary store configured (BLOB_READ_WRITE_TOKEN)');

	const id = url.searchParams.get('layer');
	if (!id) {
		// Only layers that need it: Geofabrik uploads, for one, are never replaced from Overpass.
		const ids = defaultLayerIds();
		const statuses = await Promise.all(ids.map((layer) => store.getStatus(layer)));
		const due = ids.filter((_, i) => needsRefresh(statuses[i]));
		const started = due.filter((layer) => triggerRefresh(url.origin, layer));
		return json({ started, skipped: ids.filter((layer) => !due.includes(layer)) });
	}
	const layer = DEFAULT_LAYERS.find((l) => layerId(l.country, l.level) === id);
	if (!layer) error(404, `${id} is not a default layer`);
	await refreshLayer(store, layer.country, layer.level);
	return json({ layer: id, status: await store.getStatus(id) });
}

// Vercel Cron sends GET (with the CRON_SECRET bearer token); triggerRefresh POSTs.
export const GET: RequestHandler = ({ request, url }) => handle(request, url);
export const POST: RequestHandler = ({ request, url }) => handle(request, url);
