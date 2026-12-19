import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { FeatureCollection } from 'geojson';
import { quantize } from 'topojson-client';
import { topology } from 'topojson-server';
import type { Objects, Topology } from 'topojson-specification';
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
	const { text, gzipped } = encodeBoundaries(fc);
	const bytes = gzipped.byteLength;
	if (bytes > MAX_LAYER_BYTES)
		throw new Error(
			`${id} is ${(bytes / 1e6).toFixed(1)} MB compressed, too large to serve (limit ${(MAX_LAYER_BYTES / 1e6).toFixed(1)} MB); it needs splitting`
		);
	// The version follows the content: an unchanged layer keeps its version, so clients
	// don't re-match their tracks and cached responses stay valid.
	const hash = createHash('sha256').update(text).digest('hex').slice(0, 12);
	const version = `store-${hash}`;
	const unchanged = version === previous?.version && !!previous.dataPath;
	const dataPath = unchanged ? previous.dataPath! : await store.putData(id, gzipped, hash);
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

/**
 * Largest compressed layer to store. The data route streams it from Blob, and Vercel's guidance is
 * that streamed responses aren't held to the 4.5 MB Function response limit (its limits page
 * doesn't say so outright). If that's wrong, a layer over 4.5 MB fails to load in the app with
 * FUNCTION_RESPONSE_PAYLOAD_TOO_LARGE. TopoJSON keeps even France's communes far below either.
 * Overridable for testing.
 */
const MAX_LAYER_BYTES = Number(process.env.MAX_LAYER_BYTES) || 20e6;

/** Grid step of the stored coordinates: ~10 m, ten times finer than the simplification (~0.001°). */
const PRECISION_DEG = 1e-4;

/** A layer as stored: TopoJSON (see boundary-format.ts), quantized to PRECISION_DEG, and gzipped. */
export function encodeBoundaries(fc: BoundaryCollection) {
	// Same cast as boundaries.ts: the topojson typings disagree on the properties type.
	const topo = topology({ b: fc as FeatureCollection }) as unknown as Topology<Objects<object>>;
	// Steps across the layer's extent for the fixed precision (whatever the country's size).
	const [x0, y0, x1, y1] = topo.bbox ?? [0, 0, 0, 0];
	const steps = Math.min(1e7, Math.max(1e4, Math.ceil(Math.max(x1 - x0, y1 - y0) / PRECISION_DEG)));
	const text = JSON.stringify(quantize(topo, steps));
	return { text, gzipped: new Uint8Array(gzipSync(text, { level: 9 })) };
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
