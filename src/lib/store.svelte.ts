import { simplify } from '@turf/turf';
import { unionIds, type LayerAreas } from './areas';
import type { TimeSource } from './tracks';
import type { RemoteConnectorData, TrackCollection } from './types';

export type StoredTrack = {
	id: string;
	name: string;
	/** Track start time if known, otherwise when it was added. */
	date: string;
	/** Where `date` came from (missing: saved before this was recorded). */
	dateSource?: TimeSource;
	addedAt: string;
	/** Boundary ids this track passes through (union of `areas`). */
	boundaryIds: string[];
	/** Areas per layer with the layer version; missing in tracks saved before per-layer collecting. */
	areas?: LayerAreas;
	/** Simplified geometry, for drawing only. */
	lines: TrackCollection;
};

export type CollectedEntry = { firstDate: string; trackIds: string[] };

/** Visits to an area: the tracks and synced activities that passed through it (each counts once). */
export const visits = (entry: CollectedEntry) => entry.trackIds.length;

const STORAGE_KEY = 'areacollector:v1';

/**
 * Client-side mock of the collection, persisted to localStorage.
 * Keep the public API (tracks, collected, addTrack, removeTrack, reset) small so a
 * backend can replace the storage later.
 */
class CollectionStore {
	tracks = $state<StoredTrack[]>([]);
	saveError = $state<string | null>(null);
	/** Activities synced by connectors (read-only, served from local files; not saved in localStorage). */
	remote = $state.raw<RemoteConnectorData[]>([]);
	/** Simplified lines of all synced activities, for drawing. */
	syncedLines = $state.raw<TrackCollection | null>(null);

	collected = $derived.by(() => {
		const map: Record<string, CollectedEntry> = {};
		for (const t of this.tracks) {
			for (const id of t.boundaryIds) {
				const e = (map[id] ??= { firstDate: t.date, trackIds: [] });
				e.trackIds.push(t.id);
				if (t.date < e.firstDate) e.firstDate = t.date;
			}
		}
		for (const c of this.remote) {
			for (const a of c.activities) {
				for (const id of a.boundaryIds) {
					const e = (map[id] ??= { firstDate: a.startTime, trackIds: [] });
					e.trackIds.push(`${c.id}:${a.id}`);
					if (a.startTime < e.firstDate) e.firstDate = a.startTime;
				}
			}
		}
		return map;
	});

	constructor() {
		if (typeof localStorage === 'undefined') return;
		try {
			const raw = localStorage.getItem(STORAGE_KEY);
			if (raw) this.tracks = JSON.parse(raw).tracks ?? [];
		} catch (e) {
			console.warn('Could not read saved collection', e);
		}
	}

	async loadRemote() {
		try {
			const res = await fetch('/api/tracks');
			if (res.ok) this.remote = (await res.json()).connectors;
		} catch (e) {
			console.warn('Could not load synced activities', e);
		}
	}

	async loadSyncedLines() {
		try {
			const res = await fetch('/api/tracks/lines');
			if (res.ok) this.syncedLines = await res.json();
		} catch (e) {
			console.warn('Could not load synced tracks', e);
		}
	}

	addTrack(input: {
		name: string;
		time?: string;
		timeSource?: TimeSource;
		lines: TrackCollection;
		areas: LayerAreas;
	}) {
		const now = new Date().toISOString();
		this.tracks.push({
			id: crypto.randomUUID(),
			name: input.name,
			date: input.time ?? now,
			dateSource: input.time ? (input.timeSource ?? 'track') : 'upload',
			addedAt: now,
			areas: input.areas,
			boundaryIds: unionIds(input.areas),
			// ~5 m tolerance keeps tracks recognisable while keeping localStorage small.
			lines: simplify(input.lines, { tolerance: 0.00005 })
		});
		this.#save();
	}

	/**
	 * Records tracks' areas per layer (e.g. after layers loaded or changed), with one save:
	 * saving serializes every track, so per-result saves get slow with many tracks.
	 */
	setLayerAreas(updates: { trackId: string; layerId: string; version: string; ids: string[] }[]) {
		const byTrack = Map.groupBy(updates, (u) => u.trackId);
		for (const t of this.tracks) {
			const mine = byTrack.get(t.id);
			if (!mine) continue;
			// Tracks saved before per-layer collecting keep their old ids until each layer has run.
			const legacy = t.areas ? [] : t.boundaryIds;
			const areas = { ...t.areas };
			for (const u of mine) areas[u.layerId] = { version: u.version, ids: u.ids };
			t.areas = areas;
			t.boundaryIds = [...new Set([...legacy, ...unionIds(areas)])];
		}
		if (updates.length) this.#save();
	}

	removeTrack(id: string) {
		this.tracks = this.tracks.filter((t) => t.id !== id);
		this.#save();
	}

	reset() {
		this.tracks = [];
		this.#save();
	}

	#save() {
		try {
			localStorage.setItem(STORAGE_KEY, JSON.stringify({ tracks: $state.snapshot(this.tracks) }));
			this.saveError = null;
		} catch (e) {
			console.error(e);
			this.saveError = 'Browser storage is full: this change will be lost on reload.';
		}
	}
}

export const collection = new CollectionStore();
