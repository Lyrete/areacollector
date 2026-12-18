/// <reference lib="webworker" />
import { collect, indexBoundaries } from './collect';
import type { BoundaryCollection, TrackCollection } from './types';

export type WorkerRequest =
	| { type: 'addLayer'; layerId: string; boundaries: BoundaryCollection }
	| { type: 'removeLayer'; layerId: string }
	| { type: 'collect'; requestId: number; lines: TrackCollection; layerIds?: string[] };

export type WorkerResponse =
	| { type: 'result'; requestId: number; ids: Record<string, string[]> }
	| { type: 'error'; requestId: number; message: string };

const layers = new Map<string, ReturnType<typeof indexBoundaries>>();

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
	const msg = e.data;
	if (msg.type === 'addLayer') {
		layers.set(msg.layerId, indexBoundaries(msg.boundaries.features));
		return;
	}
	if (msg.type === 'removeLayer') {
		layers.delete(msg.layerId);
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
		self.postMessage({
			type: 'error',
			requestId: msg.requestId,
			message: err instanceof Error ? err.message : String(err)
		} satisfies WorkerResponse);
	}
};
