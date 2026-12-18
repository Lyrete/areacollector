import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pendingLayers, sameIds, unionIds, type LayerAreas } from '../areas';
import { collect, indexBoundaries } from '../collect';
import type { BoundaryCollection, TrackCollection } from '../types';
import { listBoundaryLayers, type CachedLayer } from './boundaries';
import {
	activityPath,
	listConnectorDirs,
	manifestPath,
	releaseLock,
	tryLock,
	writeJsonAtomic,
	type Manifest
} from './connectors/storage';

export type IndexedLayer = {
	id: string;
	version: string;
	index: ReturnType<typeof indexBoundaries>;
};

// Parsed + indexed layers, reused across runs while the file version stays the same.
const indexCache = new Map<string, IndexedLayer>();

/** Indexes the given (default: all cached) boundary layers for collecting. */
export async function loadIndexedLayers(layers?: CachedLayer[]): Promise<IndexedLayer[]> {
	const list = layers ?? (await listBoundaryLayers());
	return list.map((l) => {
		const cached = indexCache.get(l.id);
		if (cached?.version === l.version) return cached;
		const fc = JSON.parse(readFileSync(l.file, 'utf8')) as BoundaryCollection;
		const indexed = { id: l.id, version: l.version, index: indexBoundaries(fc.features) };
		indexCache.set(l.id, indexed);
		return indexed;
	});
}

/**
 * Collects a track against the layers it hasn't been collected against yet.
 * Areas of layers not in `layers` (e.g. no longer cached) are kept.
 */
export function collectAreas(
	lines: TrackCollection,
	areas: LayerAreas | undefined,
	layers: IndexedLayer[],
	force = false
): { areas: LayerAreas; boundaryIds: string[] } {
	const next: LayerAreas = { ...areas };
	for (const l of pendingLayers(areas, layers, force))
		next[l.id] = { version: l.version, ids: collect(lines, l.index) };
	return { areas: next, boundaryIds: unionIds(next) };
}

export type CollectProgress = {
	connector: string;
	done: number;
	total: number;
	/** Layer ids with pending work in this connector. */
	layers: string[];
};

export type CollectResult = {
	/** Activities collected against at least one layer. */
	processed: number;
	/** Activities whose collected areas changed. */
	changed: number;
	layers: string[];
	/** Layers that had pending work. */
	collectedLayers: string[];
	/** Connectors skipped because another process (e.g. a sync) holds their lock. */
	skipped: string[];
};

/**
 * Collects every synced activity against the layers it's missing (or all layers with `force`).
 * Yields to the event loop between activities so a server stays responsive.
 */
export async function collectPending(
	opts: {
		connectors?: string[];
		force?: boolean;
		signal?: AbortSignal;
		onProgress?: (p: CollectProgress) => void;
		/** Called after each manifest write, e.g. to ignore our own writes in a file watcher. */
		onSave?: (path: string) => void;
	} = {}
): Promise<CollectResult> {
	const layers = await loadIndexedLayers();
	const result: CollectResult = {
		processed: 0,
		changed: 0,
		layers: layers.map((l) => l.id),
		collectedLayers: [],
		skipped: []
	};
	if (layers.length === 0) return result;

	for (const connector of opts.connectors ?? (await listConnectorDirs())) {
		const lock = tryLock(connector);
		if (!lock) {
			result.skipped.push(connector);
			continue;
		}
		try {
			const path = manifestPath(connector);
			let manifest: Manifest;
			try {
				manifest = JSON.parse(await readFile(path, 'utf8'));
			} catch {
				continue; // nothing synced yet
			}
			const todo = Object.entries(manifest.activities).filter(
				([, e]) => e.status === 'ok' && pendingLayers(e.areas, layers, opts.force).length > 0
			);
			if (todo.length === 0) continue;
			const pendingIds = [
				...new Set(
					todo.flatMap(([, e]) => pendingLayers(e.areas, layers, opts.force).map((l) => l.id))
				)
			];
			for (const id of pendingIds)
				if (!result.collectedLayers.includes(id)) result.collectedLayers.push(id);
			const save = () => {
				writeJsonAtomic(path, manifest);
				opts.onSave?.(path);
			};

			opts.onProgress?.({ connector, done: 0, total: todo.length, layers: pendingIds });
			for (const [i, [id, entry]] of todo.entries()) {
				if (opts.signal?.aborted) break;
				let lines: TrackCollection;
				try {
					lines = JSON.parse(await readFile(activityPath(connector, id), 'utf8'));
				} catch {
					continue; // track file missing: leave it pending
				}
				const { areas, boundaryIds } = collectAreas(lines, entry.areas, layers, opts.force);
				if (!sameIds(entry.boundaryIds, boundaryIds)) result.changed++;
				entry.areas = areas;
				entry.boundaryIds = boundaryIds;
				result.processed++;
				opts.onProgress?.({ connector, done: i + 1, total: todo.length, layers: pendingIds });
				if ((i + 1) % 25 === 0) save();
				await new Promise((r) => setImmediate(r));
			}
			save();
		} finally {
			if (lock === 'acquired') releaseLock(connector);
		}
	}
	return result;
}
