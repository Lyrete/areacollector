import CollectWorker from './collect.worker?worker';
import type { WorkerRequest, WorkerResponse } from './collect.worker';
import type { BoundaryCollection } from './types';
import type { TrackCollection } from './tracks';

/** Promise-based wrapper around the collect worker. */
export class Collector {
	#worker = new CollectWorker();
	#nextId = 0;
	#pending = new Map<
		number,
		{ resolve: (ids: Record<string, string[]>) => void; reject: (e: Error) => void }
	>();

	constructor() {
		this.#worker.onmessage = (e: MessageEvent<WorkerResponse>) => {
			const p = this.#pending.get(e.data.requestId);
			if (!p) return;
			this.#pending.delete(e.data.requestId);
			if (e.data.type === 'result') p.resolve(e.data.ids);
			else p.reject(new Error(e.data.message));
		};
	}

	addLayer(layerId: string, boundaries: BoundaryCollection) {
		this.#post({ type: 'addLayer', layerId, boundaries });
	}

	removeLayer(layerId: string) {
		this.#post({ type: 'removeLayer', layerId });
	}

	/** Boundary ids the lines pass through, per loaded layer (or only `layerIds`). */
	collect(lines: TrackCollection, layerIds?: string[]): Promise<Record<string, string[]>> {
		const requestId = this.#nextId++;
		return new Promise((resolve, reject) => {
			this.#pending.set(requestId, { resolve, reject });
			this.#post({ type: 'collect', requestId, lines, layerIds });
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
