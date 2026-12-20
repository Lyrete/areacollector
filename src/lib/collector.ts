import CollectWorker from './collect.worker?worker';
import type { WorkerRequest, WorkerResponse } from './collect.worker';
import { tileUrl } from './layer-tiles';
import type { BoundaryCollection, LayerArea, LayerData } from './types';
import type { TrackCollection } from './tracks';

/** Promise-based wrapper around the collect worker. */
export class Collector {
	#worker = new CollectWorker();
	#nextId = 0;
	#pending = new Map<number, { resolve: (data: never) => void; reject: (e: Error) => void }>();

	constructor() {
		this.#worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
			const p = this.#pending.get(e.data.requestId);
			if (!p) return;
			this.#pending.delete(e.data.requestId);
			if (e.data.type === 'result') p.resolve(e.data.ids as never);
			else if (e.data.type === 'layer') p.resolve(e.data.areas as never);
			else if (e.data.type === 'tile') p.resolve(e.data.data as never);
			else p.reject(new Error(e.data.message));
		};
	}

	addLayer(layerId: string, boundaries: BoundaryCollection) {
		this.#post({ type: 'addLayer', layerId, boundaries });
	}

	/**
	 * Fetches and decodes a layer in the worker, which indexes it for collecting and tiles it for
	 * the map. The page gets the areas without geometry; the map gets the tiles (see tile).
	 */
	async loadLayer(layerId: string, url: string): Promise<LayerData> {
		const areas = await this.#request<LayerArea[]>((requestId) => ({
			type: 'loadLayer',
			requestId,
			layerId,
			url
		}));
		return { features: areas, source: tileUrl(layerId) };
	}

	/** A vector tile of a loaded layer, for the map's tile protocol (layer-tiles.ts). */
	tile(layerId: string, z: number, x: number, y: number): Promise<ArrayBuffer> {
		return this.#request((requestId) => ({ type: 'tile', requestId, layerId, z, x, y }));
	}

	removeLayer(layerId: string) {
		this.#post({ type: 'removeLayer', layerId });
	}

	/** Boundary ids the lines pass through, per loaded layer (or only `layerIds`). */
	collect(lines: TrackCollection, layerIds?: string[]): Promise<Record<string, string[]>> {
		return this.#request((requestId) => ({ type: 'collect', requestId, lines, layerIds }));
	}

	#request<T>(msg: (requestId: number) => WorkerRequest): Promise<T> {
		const requestId = this.#nextId++;
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(requestId, { resolve: resolve as (data: never) => void, reject });
			this.#post(msg(requestId));
		});
	}

	destroy() {
		this.#worker.terminate();
		for (const p of this.#pending.values()) p.reject(new Error('Collector destroyed'));
		this.#pending.clear();
	}

	#post(msg: WorkerRequest) {
		this.#worker.postMessage(msg);
	}
}
