import { createHash } from 'node:crypto';
import { waitUntil } from '@vercel/functions';
import { DEFAULT_LAYERS, layerId } from '../config';
import { fetchBoundaries } from './boundaries';
import { PROCESSING_VERSION, type BoundaryStore, type LayerStatus } from './boundary-store';
import type { BoundaryCollection } from '../types';

/**
 * Fetches a default layer from Overpass into the store. Runs in its own function invocation
 * (POSTed by triggerRefresh or the weekly cron), so it has the whole maxDuration to itself.
 * While it runs, and if it fails, the previous data stays available.
 */
export async function refreshLayer(store: BoundaryStore, country: string, level: number) {
	const id = layerId(country, level);
	const previous = await store.getStatus(id);
	const startedAt = new Date().toISOString();
	await store.setStatus(id, {
		...keptFields(previous),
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
		if (await replacedMeanwhile(store, id, startedAt)) return;
		const { unchanged, status } = await storeLayer(store, id, fc, {
			previous,
			startedAt,
			source: 'overpass'
		});
		console.log(
			`[refresh ${id}] ${unchanged ? 'unchanged' : 'stored'} ${fc.features.length} features (${status.version})`
		);
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		console.error(`[refresh ${id}] failed:`, error);
		if (await replacedMeanwhile(store, id, startedAt).catch(() => false)) return;
		await store.setStatus(id, {
			...keptFields(previous),
			state: 'error',
			startedAt,
			error,
			processing: PROCESSING_VERSION
		});
	}
}

/**
 * Whether new data was stored while this refresh ran (a Geofabrik upload, or another refresh), so
 * that its result, or its failure, mustn't overwrite the status. Every writer sets its own
 * startedAt, so a ready status with another one is someone else's newer result.
 */
async function replacedMeanwhile(store: BoundaryStore, id: string, startedAt: string) {
	const latest = await store.getStatus(id);
	const replaced = latest?.state === 'ready' && !!latest.dataPath && latest.startedAt !== startedAt;
	if (replaced)
		console.log(
			`[refresh ${id}] ${latest.source ?? 'another'} data was stored meanwhile (${latest.version}); keeping it`
		);
	return replaced;
}

/** What a refresh keeps from the previous status while it runs, and if it fails. */
const keptFields = (previous: LayerStatus | null) => ({
	dataPath: previous?.dataPath,
	version: previous?.version,
	features: previous?.features,
	refreshedAt: previous?.refreshedAt,
	source: previous?.source,
	sourceMd5: previous?.sourceMd5,
	sourceSequence: previous?.sourceSequence,
	checkedSequence: previous?.checkedSequence,
	name: previous?.name
});

/**
 * Stores a layer's processed data and marks it ready (used by the Overpass refresh and the
 * Geofabrik upload script). Throws, storing nothing, if the data is too large to serve.
 */
export async function storeLayer(
	store: BoundaryStore,
	id: string,
	fc: BoundaryCollection,
	{
		previous,
		startedAt = new Date().toISOString(),
		source,
		sourceMd5,
		sourceSequence,
		name = previous?.name
	}: {
		previous: LayerStatus | null;
		startedAt?: string;
		source: NonNullable<LayerStatus['source']>;
		sourceMd5?: string;
		sourceSequence?: number;
		/** Display name (kept from the previous status if not given). */
		name?: LayerStatus['name'];
	}
): Promise<{ unchanged: boolean; bytes: number; status: LayerStatus }> {
	const json = JSON.stringify(fc);
	// The app serves the data from a Vercel Function, whose responses are capped at 4.5 MB.
	const bytes = Buffer.byteLength(json);
	if (bytes > MAX_LAYER_BYTES)
		throw new Error(
			`${id} is ${(bytes / 1e6).toFixed(1)} MB, too large to serve (limit ${(MAX_LAYER_BYTES / 1e6).toFixed(1)} MB); it needs splitting or compression`
		);
	// The version follows the content: an unchanged layer keeps its version, so clients
	// don't re-match their tracks and cached responses stay valid.
	const hash = createHash('sha256').update(json).digest('hex').slice(0, 12);
	const version = `store-${hash}`;
	const unchanged = version === previous?.version && !!previous.dataPath;
	const dataPath = unchanged ? previous.dataPath! : await store.putData(id, json, hash);
	const status: LayerStatus = {
		state: 'ready',
		dataPath,
		version,
		features: fc.features.length,
		refreshedAt: new Date().toISOString(),
		startedAt,
		processing: PROCESSING_VERSION,
		source,
		sourceMd5,
		sourceSequence,
		name
	};
	await store.setStatus(id, status);
	if (previous?.dataPath && previous.dataPath !== dataPath) {
		await store
			.deleteData(previous.dataPath)
			.catch((e) => console.warn(`[store ${id}] could not delete old data:`, e));
	}
	return { unchanged, bytes, status };
}

/** Just under the 4.5 MB Vercel Function response limit. Overridable for testing. */
const MAX_LAYER_BYTES = Number(process.env.MAX_LAYER_BYTES) || 4.4e6;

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
