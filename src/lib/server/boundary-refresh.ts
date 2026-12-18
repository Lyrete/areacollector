import { waitUntil } from '@vercel/functions';
import { DEFAULT_LAYERS, layerId } from '../config';
import { fetchBoundaries } from './boundaries';
import { PROCESSING_VERSION, type BoundaryStore } from './boundary-store';

/**
 * Fetches a default layer from Overpass into the store. Runs in its own function invocation
 * (POSTed by triggerRefresh or the weekly cron), so it has the whole maxDuration to itself.
 * While it runs, and if it fails, the previous data stays available.
 */
export async function refreshLayer(store: BoundaryStore, country: string, level: number) {
	const id = layerId(country, level);
	const previous = await store.getStatus(id);
	const keep = {
		dataUrl: previous?.dataUrl,
		version: previous?.version,
		features: previous?.features,
		refreshedAt: previous?.refreshedAt
	};
	const startedAt = new Date().toISOString();
	await store.setStatus(id, {
		...keep,
		state: 'refreshing',
		startedAt,
		processing: PROCESSING_VERSION
	});
	try {
		const fc = await fetchBoundaries(country, level, {
			// Stay inside maxDuration (300 s), leaving time to store the result.
			deadline: Date.now() + 240_000,
			onRetry: (err, attempt, delayMs) =>
				console.warn(
					`[refresh ${id}] Overpass attempt ${attempt - 1} failed, retrying in ${delayMs} ms:`,
					err
				)
		});
		if (fc.features.length === 0) throw new Error(`Overpass returned no ${id} boundaries`);
		const dataUrl = await store.putData(id, JSON.stringify(fc));
		const refreshedAt = new Date().toISOString();
		await store.setStatus(id, {
			state: 'ready',
			dataUrl,
			version: `store-${Date.parse(refreshedAt)}`,
			features: fc.features.length,
			refreshedAt,
			startedAt,
			processing: PROCESSING_VERSION
		});
		if (keep.dataUrl && keep.dataUrl !== dataUrl) {
			await store
				.deleteData(keep.dataUrl)
				.catch((e) => console.warn(`[refresh ${id}] could not delete old data:`, e));
		}
		console.log(`[refresh ${id}] stored ${fc.features.length} features`);
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		console.error(`[refresh ${id}] failed:`, error);
		await store.setStatus(id, {
			...keep,
			state: 'error',
			startedAt,
			error,
			processing: PROCESSING_VERSION
		});
	}
}

const pending = new Set<string>();

/**
 * Starts refreshing a layer in a separate invocation of the refresh endpoint and returns at once.
 * Deduplicated per instance; across instances the stored "refreshing" status prevents repeats.
 */
export function triggerRefresh(origin: string, id: string) {
	const secret = process.env.CRON_SECRET;
	if (!secret) {
		console.warn(`[refresh ${id}] CRON_SECRET is not set; cannot start a background refresh.`);
		return false;
	}
	if (pending.has(id)) return true;
	pending.add(id);
	const request = fetch(
		new URL(`/api/boundaries/refresh?layer=${encodeURIComponent(id)}`, origin),
		{
			method: 'POST',
			// A JSON body: SvelteKit rejects body-less cross-origin POSTs (no Origin header here) as CSRF.
			headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' },
			body: '{}',
			// We only need the request to arrive; the refresh invocation runs on without us.
			signal: AbortSignal.timeout(10_000)
		}
	)
		.catch((e) => {
			// The timeout aborting a still-running refresh is expected.
			if (!(e instanceof DOMException && e.name === 'TimeoutError'))
				console.warn(`[refresh ${id}] could not start:`, e);
		})
		.finally(() => pending.delete(id));
	waitUntil(request);
	return true;
}

export const defaultLayerIds = () => DEFAULT_LAYERS.map((l) => layerId(l.country, l.level));
