import { boundariesUrl, DEFAULT_LAYERS, layerId } from './config';
import { areasOf, fetchLayer } from './fetch-layer';
import type { LayerData, LayerInfo } from './types';
import type { CollectedEntry } from './store.svelte';

const STORAGE_KEY = 'areacollector:layers';
/** A tab coming back after this long rechecks the catalogue. */
const RECHECK_AFTER = 10 * 60 * 1000;

/** A layer's country: ids are `<CC>-<level>`. */
const countryOf = (id: string) => id.split('-')[0];

/** At most one layer per country is shown: keeps the first of each country, in list order. */
function onePerCountry(ids: string[]) {
	return ids.filter((id, i) => ids.findIndex((e) => countryOf(e) === countryOf(id)) === i);
}

export type CollectedSort = 'name' | 'visits';

type Persisted = {
	enabled: string[];
	showSyncedTracks: boolean;
	showUploadedTracks: boolean;
	/** Order of the Collected list. */
	collectedSort?: CollectedSort;
	/** Layer ids the user has been shown (for the "new layers" popup). */
	seen?: string[];
};

/**
 * Which boundary layers (country + admin level) exist, which are switched on, and their data.
 * Layer data is fetched lazily the first time a layer is enabled.
 */
class LayerStore {
	catalogue = $state.raw<LayerInfo[]>([]);
	catalogueError = $state<string | null>(null);
	enabled = $state<string[]>([]);
	/** Loaded boundary data by layer id (reassigned, not mutated, so it stays raw). */
	data = $state.raw<Record<string, LayerData>>({});
	loading = $state<Record<string, boolean>>({});
	errors = $state<Record<string, string>>({});
	showSyncedTracks = $state(true);
	showUploadedTracks = $state(true);
	collectedSort = $state<CollectedSort>('name');
	/** Layer ids already seen; null until first stored (then every current layer counts as seen). */
	seen = $state<string[] | null>(null);

	/**
	 * Fetches and decodes a layer's data: the page sets the collect worker's, which does it off the
	 * main thread (and indexes the layer). Until then, it's done here.
	 */
	loader: ((id: string, url: string) => Promise<LayerData>) | null = null;
	/** Called whenever a layer's data has loaded or reloaded (e.g. to feed the collect worker). */
	onLoaded: ((id: string, data: LayerData, version: string, viaLoader: boolean) => void) | null =
		null;
	/** Version of each layer's loaded data. */
	#loadedVersions: Record<string, string> = {};

	/** Enabled layers whose data is loaded, in catalogue order. */
	visible = $derived(
		this.catalogue
			.filter((l) => this.enabled.includes(l.id) && this.data[l.id])
			.map((info) => ({ info, data: this.data[info.id] }))
	);

	/**
	 * Enabled layers being fetched in the background by the deployment (boundary store) that have
	 * no data to show yet. The catalogue is polled until they're ready.
	 */
	waiting = $derived(
		this.catalogue.filter(
			(l) => this.enabled.includes(l.id) && l.status === 'refreshing' && !this.data[l.id]
		)
	);
	/** Enabled layers with nothing to show because loading (or the background refresh) failed. */
	failed = $derived(
		this.catalogue.filter(
			(l) => this.enabled.includes(l.id) && !this.data[l.id] && this.errors[l.id]
		)
	);
	#poll: ReturnType<typeof setTimeout> | undefined;
	/** When the catalogue was last loaded (for rechecking when the tab comes back). */
	#loadedAt = 0;

	/**
	 * Layers added since the user last looked (dismissed the popup or opened the menu). Layers they
	 * have switched on aren't new, whatever `seen` says (e.g. a layer missing from the catalogue
	 * when it was first stored).
	 */
	newLayers = $derived.by(() => {
		const seen = this.seen;
		return seen
			? this.catalogue.filter(
					(l) => !seen.includes(l.id) && !this.enabled.includes(l.id) && !this.data[l.id]
				)
			: [];
	});

	constructor() {
		if (typeof localStorage === 'undefined') return;
		try {
			const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Persisted | null;
			if (saved) {
				// Settings from before the one-per-country rule may have several: the earliest wins.
				this.enabled = onePerCountry(saved.enabled);
				this.showSyncedTracks = saved.showSyncedTracks;
				this.showUploadedTracks = saved.showUploadedTracks;
				this.collectedSort = saved.collectedSort === 'visits' ? 'visits' : 'name';
				this.seen = saved.seen ?? null;
				if (this.enabled.length !== saved.enabled.length) this.#save();
			}
		} catch {
			// ignore corrupt settings
		}
	}

	/**
	 * Loads the catalogue, then the data of every enabled layer. Afterwards, rechecks it when the tab
	 * comes back after a while, so new layers and updated data show up in long-open tabs.
	 */
	init() {
		document.addEventListener('visibilitychange', () => {
			if (document.visibilityState === 'visible' && Date.now() - this.#loadedAt > RECHECK_AFTER)
				void this.refreshCatalogue();
		});
		return this.refreshCatalogue();
	}

	/**
	 * (Re)loads the catalogue: new layers show up in the menu, and enabled layers whose data
	 * changed on the server are reloaded.
	 */
	async refreshCatalogue() {
		try {
			const res = await fetch('/api/boundaries');
			if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
			this.catalogue = (await res.json()).layers;
			this.catalogueError = null;
			this.#loadedAt = Date.now();
		} catch (e) {
			this.catalogueError = `Could not list boundary layers: ${e instanceof Error ? e.message : e}`;
			return;
		}
		const ids = new Set(this.catalogue.map((l) => l.id));
		// First visit (or settings from before this existed): nothing is "new".
		if (this.seen === null) this.markSeen();
		// Keep choices for layers that are missing right now; fall back to defaults if none exist.
		if (!this.enabled.some((id) => ids.has(id))) {
			const defaults = DEFAULT_LAYERS.map((l) => layerId(l.country, l.level)).filter((id) =>
				ids.has(id)
			);
			this.enabled = onePerCountry(
				defaults.length ? defaults : this.catalogue.slice(0, 1).map((l) => l.id)
			);
			this.#save();
		}
		await Promise.all(this.enabled.filter((id) => ids.has(id)).map((id) => this.#load(id)));
		this.#schedulePoll();
	}

	/** While an enabled layer is refreshing in the background, check again every 10 s. */
	#schedulePoll() {
		clearTimeout(this.#poll);
		const refreshing = this.catalogue.some(
			(l) => this.enabled.includes(l.id) && l.status === 'refreshing'
		);
		if (refreshing) this.#poll = setTimeout(() => void this.refreshCatalogue(), 10_000);
	}

	/** Marks every current layer as seen. Ids of layers that disappeared stay, so they don't come back as new. */
	markSeen() {
		const seen = new Set([
			...(this.seen ?? []),
			...this.catalogue.map((l) => l.id),
			...this.enabled
		]);
		if (this.seen && seen.size === this.seen.length) return;
		this.seen = [...seen].sort();
		this.#save();
	}

	isEnabled(id: string) {
		return this.enabled.includes(id);
	}

	/** Switches a layer on (replacing its country's other layer: one per country) or off. */
	setEnabled(id: string, on: boolean) {
		if (on && !this.enabled.includes(id)) {
			this.enabled = [...this.enabled.filter((e) => countryOf(e) !== countryOf(id)), id];
			void this.#load(id);
			this.#schedulePoll();
		} else if (!on) {
			this.enabled = this.enabled.filter((e) => e !== id);
		}
		this.#save();
	}

	setCollectedSort(sort: CollectedSort) {
		this.collectedSort = sort;
		this.#save();
	}

	setOverlay(key: 'showSyncedTracks' | 'showUploadedTracks', on: boolean) {
		this[key] = on;
		this.#save();
	}

	info(id: string) {
		return this.catalogue.find((l) => l.id === id);
	}

	/** Collected / total for a layer; collected is null until the layer's data is loaded. */
	stats(id: string, collected: Record<string, CollectedEntry>) {
		const data = this.data[id];
		const total = data?.features.length ?? this.info(id)?.features ?? null;
		if (!data) return { collected: null, total };
		let n = 0;
		for (const f of data.features) if (collected[f.properties.id]) n++;
		return { collected: n, total };
	}

	/** Loads a layer's data unless the loaded version is current. */
	async #load(id: string) {
		const info = this.info(id);
		if (!info || this.loading[id]) return;
		if (this.data[id] && this.#loadedVersions[id] === info.version) return;
		// Deployment: no data until the background refresh has stored some (see `waiting`).
		if (info.status && !info.hasData) {
			if (info.status === 'error') this.errors[id] = info.error ?? 'Background refresh failed';
			else delete this.errors[id];
			return;
		}
		this.loading[id] = true;
		delete this.errors[id];
		try {
			const url = new URL(
				boundariesUrl(info.country, info.level, info.version),
				location.href
			).toString();
			const loader = this.loader;
			const fc: LayerData = loader
				? await loader(id, url)
				: await fetchLayer(url).then((g) => ({ features: areasOf(g), source: g }));
			this.data = { ...this.data, [id]: fc };
			this.#loadedVersions[id] = info.version;
			this.onLoaded?.(id, fc, info.version, !!loader);
		} catch (e) {
			this.errors[id] = e instanceof Error ? e.message : String(e);
		} finally {
			this.loading[id] = false;
		}
	}

	#save() {
		try {
			const value: Persisted = {
				enabled: this.enabled,
				showSyncedTracks: this.showSyncedTracks,
				showUploadedTracks: this.showUploadedTracks,
				collectedSort: this.collectedSort,
				seen: this.seen ?? undefined
			};
			localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
		} catch {
			// storage full or unavailable: settings just won't persist
		}
	}
}

export const layers = new LayerStore();
