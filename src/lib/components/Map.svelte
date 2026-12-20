<script lang="ts" module>
	import { setWorkerUrl } from 'maplibre-gl';
	import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

	// MapLibre 6 looks for its worker next to its own module, which doesn't exist once
	// Vite has bundled it. Ship the (self-contained) worker file as an asset instead.
	setWorkerUrl(maplibreWorkerUrl);
</script>

<script lang="ts">
	import { mount, onMount, unmount, untrack } from 'svelte';
	import {
		LngLatBounds,
		Map,
		NavigationControl,
		Popup,
		type GeoJSONSource,
		type IControl,
		type LayerSpecification,
		type MapGeoJSONFeature,
		type StyleSpecification
	} from 'maplibre-gl';
	import 'maplibre-gl/dist/maplibre-gl.css';
	import { bbox } from '@turf/turf';
	import type { LayerData, LayerInfo, TrackCollection } from '#lib/types.ts';
	import { TILE_LAYER, TILE_MAX_ZOOM } from '#lib/layer-tiles.ts';
	import { visits, type CollectedEntry, type StoredTrack } from '#lib/store.svelte.ts';
	import { highlight } from '#lib/highlight.svelte.ts';
	import {
		BASEMAPS,
		boundaryFillPaint,
		boundaryLinePaint,
		trackLinePaint
	} from '#lib/map-style.ts';
	import { theme, type ResolvedTheme } from '#lib/theme.svelte.ts';
	import { format } from '#lib/format.svelte.ts';
	import SettingsMenu from '#lib/components/SettingsMenu.svelte';

	type VisibleLayer = { info: LayerInfo; data: LayerData };

	type Props = {
		/** Boundary layers to draw (enabled and loaded). */
		layers: VisibleLayer[];
		collected: Record<string, CollectedEntry>;
		tracks: StoredTrack[];
		showUploadedTracks: boolean;
		/** Tracks synced by connectors (simplified, from /api/tracks/lines). */
		syncedTracks: TrackCollection | null;
		showSyncedTracks: boolean;
		bounds: [number, number, number, number];
	};

	let {
		layers,
		collected,
		tracks,
		showUploadedTracks,
		syncedTracks,
		showSyncedTracks,
		bounds
	}: Props = $props();

	const EMPTY: TrackCollection = { type: 'FeatureCollection', features: [] };

	const sourceId = (id: string) => `b:${id}`;
	const fillId = (id: string) => `b:${id}:fill`;
	const lineId = (id: string) => `b:${id}:line`;

	let container: HTMLDivElement;
	let map: Map | undefined = $state();
	let loaded = $state(false);
	/** Boundary layers currently on the map, with the data object they were added with. */
	// Bookkeeping for imperative map calls only; it must not be reactive.
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const onMap = new globalThis.Map<string, LayerData>();
	/**
	 * Per map source, the areas marked collected in its feature state. Only those are marked (a
	 * missing state reads as not collected): a big layer has tens of thousands of areas, and state
	 * for each one is sent to MapLibre's workers.
	 */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const marked = new globalThis.Map<string, Set<string>>();
	let markedRevision = -1;
	/** Sources of tiled layers: their feature state needs the tile layer's name. */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const tiledSources = new Set<string>();
	const stateRef = (source: string, id: string) =>
		tiledSources.has(source) ? { source, sourceLayer: TILE_LAYER, id } : { source, id };

	/** Keep fitted content clear of the sidebar overlay on wide screens. */
	const padding = () =>
		window.innerWidth >= 768
			? { top: 60, bottom: 60, right: 60, left: 420 }
			: { top: 40, bottom: 40, right: 40, left: 40 };

	/** The settings button, stacked with the zoom buttons as a MapLibre control. */
	class SettingsControl implements IControl {
		#el?: HTMLDivElement;
		#app?: ReturnType<typeof mount>;
		onAdd() {
			this.#el = document.createElement('div');
			this.#el.className = 'maplibregl-ctrl maplibregl-ctrl-group';
			this.#app = mount(SettingsMenu, { target: this.#el });
			return this.#el;
		}
		onRemove() {
			if (this.#app) unmount(this.#app);
			this.#el?.remove();
		}
	}

	/**
	 * MapLibre's compass, shown only while the map is rotated or tilted: its arrow shows both, and
	 * a click turns the map back to north-up and flat.
	 */
	class ResetViewControl implements IControl {
		#compass = new NavigationControl({ showZoom: false, showCompass: true, visualizePitch: true });
		#map?: Map;
		#el?: HTMLElement;
		#update = () => {
			const m = this.#map!;
			this.#el!.hidden = Math.abs(m.getBearing()) < 0.01 && Math.abs(m.getPitch()) < 0.01;
		};
		onAdd(m: Map) {
			this.#map = m;
			this.#el = this.#compass.onAdd(m);
			this.#update();
			m.on('rotate', this.#update);
			m.on('pitch', this.#update);
			return this.#el;
		}
		onRemove() {
			this.#map?.off('rotate', this.#update);
			this.#map?.off('pitch', this.#update);
			this.#compass.onRemove();
		}
	}

	/** The basemap the map was last given, so the theme effect only swaps on a real change. */
	let basemapTheme = theme.resolved;

	onMount(() => {
		const m = new Map({
			container,
			style: BASEMAPS[basemapTheme],
			bounds,
			fitBoundsOptions: { padding: padding() }
		});
		// Bottom corners stack later controls above earlier ones: settings ends up under zoom, and
		// the reset-view button (when shown) above it.
		m.addControl(new SettingsControl(), 'bottom-right');
		m.addControl(new NavigationControl({ showCompass: false }), 'bottom-right');
		m.addControl(new ResetViewControl(), 'bottom-right');

		// Fires for the first style and after every basemap swap (which drops our layers).
		m.on('style.load', () => setupStyle(m));
		setupHover(m);

		map = m;
		return () => m.remove();
	});

	/**
	 * Where a basemap's labels start: everything we draw goes above its roads, water etc. and under
	 * its labels, so place names stay readable. Some styles (e.g. OpenFreeMap dark) put a label layer
	 * early on, so take the first label after the last non-label layer rather than the first overall.
	 */
	function labelStart(styleLayers: LayerSpecification[]) {
		const lastBase = styleLayers.findLastIndex((l) => l.type !== 'symbol');
		return styleLayers.slice(lastBase + 1).find((l) => l.type === 'symbol')?.id;
	}

	const isOurSource = (id: string) =>
		id === 'synced-tracks' || id === 'tracks' || id.startsWith('b:');

	/** A layer of ours, with the paint of theme `t`. */
	function themed(layer: LayerSpecification, t: ResolvedTheme): LayerSpecification {
		const paint =
			layer.id === 'synced-tracks-line'
				? trackLinePaint(t, 'synced')
				: layer.id === 'tracks-line'
					? trackLinePaint(t, 'uploaded')
					: layer.id.endsWith(':fill')
						? boundaryFillPaint(t)
						: boundaryLinePaint(t);
		return { ...layer, paint } as LayerSpecification;
	}

	/**
	 * The next basemap with our sources and layers carried over (sources as they are, layers in the
	 * new theme's colours), so a theme switch only replaces the basemap: MapLibre diffs the styles,
	 * keeping our sources (and their feature state) and just updating our paint.
	 */
	function withOurLayers(
		prev: StyleSpecification | undefined,
		next: StyleSpecification,
		t: ResolvedTheme
	): StyleSpecification {
		if (!prev) return next;
		const sources = { ...next.sources };
		for (const [id, source] of Object.entries(prev.sources))
			if (isOurSource(id)) sources[id] = source;
		const ours = prev.layers
			.filter((l) => 'source' in l && typeof l.source === 'string' && isOurSource(l.source))
			.map((l) => themed(l, t));
		// Uploaded tracks are drawn over the labels; the rest goes under them, as in setupStyle.
		const top = ours.filter((l) => l.id === 'tracks-line');
		const under = ours.filter((l) => l.id !== 'tracks-line');
		const layers = [...next.layers];
		const start = labelStart(layers);
		const at = start ? layers.findIndex((l) => l.id === start) : layers.length;
		layers.splice(at, 0, ...under);
		return { ...next, sources, layers: [...layers, ...top] };
	}

	/** Bumped after a theme switch, so feature state is reapplied should MapLibre have reloaded. */
	let styleRevision = $state(0);

	/** Adds our sources and layers to the first basemap; the effects below then fill them. */
	function setupStyle(m: Map) {
		// Later basemaps arrive with our layers already in them (withOurLayers).
		if (m.getSource('tracks')) return;
		const t = basemapTheme;
		const firstSymbol = labelStart(m.getStyle().layers);

		m.addSource('synced-tracks', { type: 'geojson', data: EMPTY });
		m.addLayer(
			{
				id: 'synced-tracks-line',
				type: 'line',
				source: 'synced-tracks',
				layout: { 'line-cap': 'round', 'line-join': 'round' },
				paint: trackLinePaint(t, 'synced')
			},
			firstSymbol
		);
		m.addSource('tracks', { type: 'geojson', data: EMPTY });
		m.addLayer({
			id: 'tracks-line',
			type: 'line',
			source: 'tracks',
			layout: { 'line-cap': 'round', 'line-join': 'round' },
			paint: trackLinePaint(t, 'uploaded')
		});
		loaded = true;
	}

	// Theme → basemap. Only the basemap is replaced: our layers stay and change colour.
	$effect(() => {
		const t = theme.resolved;
		const m = untrack(() => map);
		if (!m || t === basemapTheme) return;
		basemapTheme = t;
		m.setStyle(BASEMAPS[t], {
			transformStyle: (prev, next) => {
				// Once the new style is in place and drawn, check feature state (see styleRevision).
				setTimeout(() => m.once('idle', () => styleRevision++));
				return withOurLayers(prev, next, t);
			}
		});
	});

	function addBoundaryLayer(m: Map, id: string, data: LayerData) {
		marked.delete(sourceId(id)); // a new source starts without feature state
		const tiled = typeof data.source === 'string';
		if (tiled) tiledSources.add(sourceId(id));
		else tiledSources.delete(sourceId(id));
		m.addSource(
			sourceId(id),
			typeof data.source === 'string'
				? { type: 'vector', tiles: [data.source], maxzoom: TILE_MAX_ZOOM, promoteId: 'id' }
				: { type: 'geojson', data: data.source, promoteId: 'id' }
		);
		const sourceLayer = tiled ? { 'source-layer': TILE_LAYER } : {};
		// Boundaries sit below the track lines (and so below the labels too).
		m.addLayer(
			{
				id: fillId(id),
				type: 'fill',
				source: sourceId(id),
				...sourceLayer,
				paint: boundaryFillPaint(basemapTheme)
			},
			'synced-tracks-line'
		);
		m.addLayer(
			{
				id: lineId(id),
				type: 'line',
				source: sourceId(id),
				...sourceLayer,
				paint: boundaryLinePaint(basemapTheme)
			},
			'synced-tracks-line'
		);
	}

	function removeBoundaryLayer(m: Map, id: string) {
		for (const layer of [fillId(id), lineId(id)]) if (m.getLayer(layer)) m.removeLayer(layer);
		if (m.getSource(sourceId(id))) m.removeSource(sourceId(id));
	}

	function setupHover(m: Map) {
		const popup = new Popup({ closeButton: false, closeOnClick: false, offset: 8 });
		let hovered: string | null = null;

		const clear = () => {
			if (hovered) highlight.clear(hovered);
			hovered = null;
		};

		m.on('mousemove', (e) => {
			const fillLayers = [...onMap.keys()].map(fillId).filter((l) => m.getLayer(l));
			// Topmost layer first: the last-added layer is drawn on top.
			const f: MapGeoJSONFeature | undefined = fillLayers.length
				? m.queryRenderedFeatures(e.point, { layers: fillLayers })[0]
				: undefined;
			if (!f || f.id === undefined) {
				if (hovered) {
					clear();
					m.getCanvas().style.cursor = '';
					popup.remove();
				}
				return;
			}
			if (hovered !== String(f.id)) {
				hovered = String(f.id);
				highlight.set(hovered);
			}
			m.getCanvas().style.cursor = 'pointer';
			const layerInfo = layers.find((l) => sourceId(l.info.id) === f.source)?.info;
			const entry = collected[String(f.id)];
			const sv = f.properties.name_sv && f.properties.name_sv !== f.properties.name;
			popup
				.setLngLat(e.lngLat)
				.setHTML(
					`<strong>${escape(f.properties.name)}</strong>${sv ? ` <span class="popup-muted">${escape(f.properties.name_sv)}</span>` : ''}` +
						(layerInfo
							? `<br><span class="popup-muted">${escape(layerInfo.label)} · ${escape(layerInfo.country)}</span>`
							: '') +
						'<br>' +
						(entry
							? `Collected ${format.date(entry.firstDate)} · ${format.visits(visits(entry))}`
							: '<span class="popup-muted">Not collected</span>')
				)
				.addTo(m);
		});
		m.on('mouseout', () => {
			clear();
			popup.remove();
		});
	}

	function escape(s: string) {
		return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
	}

	// Visible layers → sources/layers on the map
	$effect(() => {
		if (!loaded || !map) return;
		const m = map;
		const wanted = new globalThis.Map(layers.map((l) => [l.info.id, l.data]));
		for (const [id, data] of onMap) {
			const next = wanted.get(id);
			if (next === data) continue;
			if (next) {
				// New data for a shown layer (e.g. an update): swap it in place. Feature state
				// (collected, hover) stays, so the layer doesn't flash. Tiles (same URL) are fetched
				// again, each replacing the old one once it's in.
				const tiled = tiledSources.has(sourceId(id));
				if (typeof next.source === 'string' && tiled) m.refreshTiles(sourceId(id));
				else if (typeof next.source !== 'string' && !tiled)
					(m.getSource(sourceId(id)) as GeoJSONSource).setData(next.source);
				else {
					removeBoundaryLayer(m, id);
					addBoundaryLayer(m, id, next);
				}
				onMap.set(id, next);
			} else {
				removeBoundaryLayer(m, id);
				onMap.delete(id);
			}
		}
		for (const [id, data] of wanted) {
			if (!onMap.has(id)) {
				addBoundaryLayer(m, id, data);
				onMap.set(id, data);
			}
		}
	});

	// Shared highlight (map mouseover or a hovered list row) → feature state
	let lit: { source: string; id: string }[] = [];
	$effect(() => {
		const id = highlight.boundaryId;
		void styleRevision;
		if (!loaded || !map) return;
		const m = map;
		for (const f of lit)
			if (m.getSource(f.source)) m.setFeatureState(stateRef(f.source, f.id), { hover: false });
		lit = id
			? layers
					.filter((l) => l.data.features.some((f) => f.properties.id === id))
					.map((l) => ({ source: sourceId(l.info.id), id }))
					.filter((f) => m.getSource(f.source))
			: [];
		for (const f of lit) m.setFeatureState(stateRef(f.source, f.id), { hover: true });
	});

	// Collected ids → feature state, per visible layer
	$effect(() => {
		void styleRevision;
		if (!loaded || !map) return;
		const m = map;
		// A new basemap style may come without our feature state: mark everything again.
		if (markedRevision !== styleRevision) marked.clear();
		markedRevision = styleRevision;
		for (const { info, data } of layers) {
			const source = sourceId(info.id);
			if (!m.getSource(source)) continue;
			const was = marked.get(source) ?? new Set<string>();
			// eslint-disable-next-line svelte/prefer-svelte-reactivity
			const now = new Set<string>();
			for (const f of data.features) if (collected[f.properties.id]) now.add(f.properties.id);
			for (const id of now)
				if (!was.has(id)) m.setFeatureState(stateRef(source, id), { collected: true });
			for (const id of was)
				if (!now.has(id)) m.setFeatureState(stateRef(source, id), { collected: false });
			marked.set(source, now);
		}
	});

	// Synced tracks → source + visibility
	$effect(() => {
		if (!loaded || !map) return;
		(map.getSource('synced-tracks') as GeoJSONSource).setData(syncedTracks ?? EMPTY);
	});
	$effect(() => {
		if (!loaded || !map) return;
		map.setLayoutProperty(
			'synced-tracks-line',
			'visibility',
			showSyncedTracks ? 'visible' : 'none'
		);
	});

	// Uploaded tracks → source + visibility
	$effect(() => {
		if (!loaded || !map) return;
		(map.getSource('tracks') as GeoJSONSource).setData({
			type: 'FeatureCollection',
			features: tracks.flatMap((t) => t.lines.features)
		});
	});
	$effect(() => {
		if (!loaded || !map) return;
		map.setLayoutProperty('tracks-line', 'visibility', showUploadedTracks ? 'visible' : 'none');
	});

	/** Zooms the map to a boundary or a track. */
	export function focus(target: { boundaryId: string } | { trackId: string }) {
		if (!map) return;
		let box: number[] | undefined;
		if ('boundaryId' in target) {
			box = layers
				.flatMap((l) => l.data.features)
				.find((f) => f.properties.id === target.boundaryId)?.bbox;
		} else {
			const lines = tracks.find((t) => t.id === target.trackId)?.lines;
			box = lines && bbox(lines);
		}
		if (!box) return;
		const [w, s, e, n] = box;
		map.fitBounds(new LngLatBounds([w, s], [e, n]), { padding: padding(), maxZoom: 12 });
	}
</script>

<div bind:this={container} class="h-full w-full"></div>
