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
		type MapGeoJSONFeature
	} from 'maplibre-gl';
	import 'maplibre-gl/dist/maplibre-gl.css';
	import { bbox } from '@turf/turf';
	import type { BoundaryCollection, LayerInfo, TrackCollection } from '#lib/types.ts';
	import type { CollectedEntry, StoredTrack } from '#lib/store.svelte.ts';
	import { highlight } from '#lib/highlight.svelte.ts';
	import {
		BASEMAPS,
		boundaryFillPaint,
		boundaryLinePaint,
		trackLinePaint
	} from '#lib/map-style.ts';
	import { theme } from '#lib/theme.svelte.ts';
	import SettingsMenu from '#lib/components/SettingsMenu.svelte';

	type VisibleLayer = { info: LayerInfo; data: BoundaryCollection };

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
	const onMap = new globalThis.Map<string, BoundaryCollection>();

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

	/** The basemap the map was last given, so the theme effect only swaps on a real change. */
	let basemapTheme = theme.resolved;

	onMount(() => {
		const m = new Map({
			container,
			style: BASEMAPS[basemapTheme],
			bounds,
			fitBoundsOptions: { padding: padding() }
		});
		// Bottom corners stack later controls above earlier ones: settings ends up under zoom.
		m.addControl(new SettingsControl(), 'bottom-right');
		m.addControl(new NavigationControl({ showCompass: false }), 'bottom-right');

		// Fires for the first style and after every basemap swap (which drops our layers).
		m.on('style.load', () => setupStyle(m));
		setupHover(m);

		map = m;
		return () => m.remove();
	});

	/** Adds our sources and layers to a freshly loaded basemap; the effects below then fill them. */
	function setupStyle(m: Map) {
		const t = basemapTheme;
		onMap.clear();
		lit = [];
		// Everything we draw goes above the basemap's roads, water etc. and under its labels, so place
		// names stay readable. Some styles (e.g. OpenFreeMap dark) put a label layer early on, so take
		// the first label after the last non-label layer rather than the first label overall.
		const styleLayers = m.getStyle().layers;
		const lastBase = styleLayers.findLastIndex((l) => l.type !== 'symbol');
		const firstSymbol = styleLayers.slice(lastBase + 1).find((l) => l.type === 'symbol')?.id;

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

	// Theme → basemap. Our layers are re-added on style.load, with the new theme's colours.
	$effect(() => {
		const t = theme.resolved;
		const m = untrack(() => map);
		if (!m || t === basemapTheme) return;
		basemapTheme = t;
		loaded = false;
		m.setStyle(BASEMAPS[t], { diff: false });
	});

	function addBoundaryLayer(m: Map, id: string, data: BoundaryCollection) {
		m.addSource(sourceId(id), { type: 'geojson', data, promoteId: 'id' });
		// Boundaries sit below the track lines (and so below the labels too).
		m.addLayer(
			{
				id: fillId(id),
				type: 'fill',
				source: sourceId(id),
				paint: boundaryFillPaint(basemapTheme)
			},
			'synced-tracks-line'
		);
		m.addLayer(
			{
				id: lineId(id),
				type: 'line',
				source: sourceId(id),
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
							? `Collected ${new Date(entry.firstDate).toLocaleDateString()}`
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
			if (wanted.get(id) !== data) {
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
		if (!loaded || !map) return;
		const m = map;
		for (const f of lit) if (m.getSource(f.source)) m.setFeatureState(f, { hover: false });
		lit = id
			? layers
					.filter((l) => l.data.features.some((f) => f.properties.id === id))
					.map((l) => ({ source: sourceId(l.info.id), id }))
					.filter((f) => m.getSource(f.source))
			: [];
		for (const f of lit) m.setFeatureState(f, { hover: true });
	});

	// Collected ids → feature state, per visible layer
	$effect(() => {
		if (!loaded || !map) return;
		const m = map;
		const ids = new Set(Object.keys(collected));
		for (const { info, data } of layers) {
			if (!m.getSource(sourceId(info.id))) continue;
			for (const f of data.features) {
				m.setFeatureState(
					{ source: sourceId(info.id), id: f.properties.id },
					{ collected: ids.has(f.properties.id) }
				);
			}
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
		const feature =
			'boundaryId' in target
				? layers.flatMap((l) => l.data.features).find((f) => f.properties.id === target.boundaryId)
				: tracks.find((t) => t.id === target.trackId)?.lines;
		if (!feature) return;
		const [w, s, e, n] = bbox(feature);
		map.fitBounds(new LngLatBounds([w, s], [e, n]), { padding: padding(), maxZoom: 12 });
	}
</script>

<div bind:this={container} class="h-full w-full"></div>
