/// <reference lib="webworker" />
import { collect, indexBoundaries } from './collect';
import { GeoJSONVT } from '@maplibre/geojson-vt';
import { fromGeojsonVt } from '@maplibre/vt-pbf';
import { areasOf, fetchLayer } from './fetch-layer';
import { TILE_EXTENT, TILE_LAYER, TILE_MAX_ZOOM } from './layer-tiles';
import type { BoundaryCollection, LayerArea, TrackCollection } from './types';

export type WorkerRequest =
	| { type: 'addLayer'; layerId: string; boundaries: BoundaryCollection }
	/**
	 * Fetches and decodes a layer here (off the main thread), indexes it for collecting, and tiles
	 * it for the map. Sends back its areas without geometry.
	 */
	| { type: 'loadLayer'; requestId: number; layerId: string; url: string }
	| { type: 'removeLayer'; layerId: string }
	/** A vector tile of a loaded layer (empty where it has nothing). */
	| { type: 'tile'; requestId: number; layerId: string; z: number; x: number; y: number }
	| { type: 'collect'; requestId: number; lines: TrackCollection; layerIds?: string[] };

export type WorkerResponse =
	| { type: 'result'; requestId: number; ids: Record<string, string[]> }
	| { type: 'layer'; requestId: number; areas: LayerArea[] }
	| { type: 'tile'; requestId: number; data: ArrayBuffer }
	| { type: 'error'; requestId: number; message: string };

const layers = new Map<string, ReturnType<typeof indexBoundaries>>();
const tiles = new Map<string, GeoJSONVT>();

const fail = (requestId: number, err: unknown) =>
	self.postMessage({
		type: 'error',
		requestId,
		message: err instanceof Error ? err.message : String(err)
	} satisfies WorkerResponse);

self.onmessage = async (e: MessageEvent<WorkerRequest>) => {
	const msg = e.data;
	if (msg.type === 'loadLayer') {
		try {
			const boundaries = await fetchLayer(msg.url);
			layers.set(msg.layerId, indexBoundaries(boundaries.features));
			tiles.set(
				msg.layerId,
				new GeoJSONVT(boundaries, { maxZoom: TILE_MAX_ZOOM, extent: TILE_EXTENT, buffer: 64 })
			);
			self.postMessage({
				type: 'layer',
				requestId: msg.requestId,
				areas: areasOf(boundaries)
			} satisfies WorkerResponse);
		} catch (err) {
			fail(msg.requestId, err);
		}
		return;
	}
	if (msg.type === 'addLayer') {
		layers.set(msg.layerId, indexBoundaries(msg.boundaries.features));
		return;
	}
	if (msg.type === 'removeLayer') {
		layers.delete(msg.layerId);
		tiles.delete(msg.layerId);
		return;
	}
	if (msg.type === 'tile') {
		try {
			const tile = tiles.get(msg.layerId)?.getTile(msg.z, msg.x, msg.y);
			const bytes = tile
				? fromGeojsonVt({ [TILE_LAYER]: tile }, { version: 2, extent: TILE_EXTENT })
				: new Uint8Array();
			// Its own buffer, to hand over without copying.
			const data = bytes.slice().buffer;
			self.postMessage({ type: 'tile', requestId: msg.requestId, data } satisfies WorkerResponse, [
				data
			]);
		} catch (err) {
			fail(msg.requestId, err);
		}
		return;
	}
	try {
		const ids: Record<string, string[]> = {};
		for (const [id, index] of layers) {
			if (msg.layerIds && !msg.layerIds.includes(id)) continue;
			ids[id] = collect(msg.lines, index);
		}
		self.postMessage({ type: 'result', requestId: msg.requestId, ids } satisfies WorkerResponse);
	} catch (err) {
		fail(msg.requestId, err);
	}
};
