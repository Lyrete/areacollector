<script lang="ts">
	import { onMount } from 'svelte';
	import Map from '#lib/components/Map.svelte';
	import Sidebar from '#lib/components/Sidebar.svelte';
	import LayerMenu from '#lib/components/LayerMenu.svelte';
	import { pendingLayers, type LayerAreas } from '#lib/areas.ts';
	import { Collector } from '#lib/collector.ts';
	import { APP_TITLE, MAP_BOUNDS } from '#lib/config.ts';
	import { layers } from '#lib/layers.svelte.ts';
	import { live } from '#lib/live.svelte.ts';
	import { CONNECTORS_ENABLED } from '#lib/features.ts';
	import { collection } from '#lib/store.svelte.ts';
	import { parseTrackFile } from '#lib/tracks.ts';
	import type { BoundaryCollection } from '#lib/types.ts';
	import { parseTileUrl, TILE_PROTOCOL } from '#lib/layer-tiles.ts';
	import { addProtocol, removeProtocol } from 'maplibre-gl';

	let processing = $state<string[]>([]);
	let errors = $state<string[]>([]);
	let mapRef: ReturnType<typeof Map> | undefined = $state();
	const collector = new Collector();
	/** Layer versions indexed in the worker. */
	const workerLayers: Record<string, string> = {};

	onMount(() => {
		// Each layer is indexed in the worker as it (re)loads; uploaded tracks are then collected
		// against it if they haven't been collected against this version yet. Layers that load
		// together are handled in one pass: one worker request and one save for all tracks.
		// The collect worker fetches and decodes layers (off the main thread), indexing them as it goes.
		layers.loader = (id, url) => collector.loadLayer(id, url);
		// …and cuts the map's tiles from them.
		addProtocol(TILE_PROTOCOL, async (params) => {
			const t = parseTileUrl(params.url);
			if (!t) throw new Error(`Bad tile URL ${params.url}`);
			return { data: await collector.tile(t.layerId, t.z, t.x, t.y) };
		});
		layers.onLoaded = (id, data, version, viaLoader) => {
			// Decoded on the page (no worker yet): the source is the GeoJSON itself.
			if (!viaLoader) collector.addLayer(id, data.source as BoundaryCollection);
			workerLayers[id] = version;
			queuedLayers.add(id);
			flushTimer ??= setTimeout(() => void recollect(), 0);
		};
		void layers.init();
		let stopLive = () => {};
		if (CONNECTORS_ENABLED) {
			void collection.loadRemote();
			void collection.loadSyncedLines();
			stopLive = live.start({
				onTracks: () => {
					void collection.loadRemote();
					void collection.loadSyncedLines();
				},
				onLayers: () => void layers.refreshCatalogue()
			});
		}
		return () => {
			stopLive();
			layers.onLoaded = null;
			layers.loader = null;
			removeProtocol(TILE_PROTOCOL);
			clearTimeout(flushTimer);
			collector.destroy();
		};
	});

	/** Loaded layers waiting for `recollect` (plain bookkeeping, not reactive state). */
	// eslint-disable-next-line svelte/prefer-svelte-reactivity
	const queuedLayers = new Set<string>();
	let flushTimer: ReturnType<typeof setTimeout> | undefined;

	async function recollect() {
		const layerRefs = [...queuedLayers].map((id) => ({ id, version: workerLayers[id] }));
		queuedLayers.clear();
		const results = await Promise.all(
			collection.tracks.map(async (t) => {
				const pending = pendingLayers(t.areas, layerRefs);
				if (pending.length === 0) return [];
				try {
					const ids = await collector.collect(
						$state.snapshot(t.lines),
						pending.map((l) => l.id)
					);
					return pending.map((l) => ({
						trackId: t.id,
						layerId: l.id,
						version: l.version,
						ids: ids[l.id] ?? []
					}));
				} catch (e) {
					console.warn(`Could not collect ${t.name}`, e);
					return [];
				}
			})
		);
		collection.setLayerAreas(results.flat());
		flushTimer = undefined;
		// Layers that (re)loaded meanwhile.
		if (queuedLayers.size) flushTimer = setTimeout(() => void recollect(), 0);
	}

	async function handleFiles(files: File[]) {
		await Promise.all(files.map(processFile));
	}

	async function processFile(file: File) {
		processing.push(file.name);
		try {
			const track = await parseTrackFile(file);
			// Collect against every loaded layer, enabled or not.
			const ids = await collector.collect(track.lines);
			const areas: LayerAreas = {};
			for (const [id, layerIds] of Object.entries(ids))
				areas[id] = { version: workerLayers[id], ids: layerIds };
			collection.addTrack({ ...track, areas });
		} catch (e) {
			errors.push(e instanceof Error ? e.message : `Failed to process ${file.name}`);
		} finally {
			processing.splice(processing.indexOf(file.name), 1);
		}
	}
</script>

<svelte:head>
	<title>{APP_TITLE}</title>
</svelte:head>

<main class="relative h-screen w-screen overflow-hidden">
	<Map
		bind:this={mapRef}
		layers={layers.visible}
		collected={collection.collected}
		tracks={collection.tracks}
		showUploadedTracks={layers.showUploadedTracks}
		syncedTracks={collection.syncedLines}
		showSyncedTracks={layers.showSyncedTracks}
		bounds={MAP_BOUNDS}
	/>
	<LayerMenu
		collected={collection.collected}
		hasSyncedTracks={(collection.syncedLines?.features.length ?? 0) > 0}
	/>
	<Sidebar
		collected={collection.collected}
		tracks={collection.tracks}
		connectors={collection.remote}
		collector={live.collector}
		{processing}
		{errors}
		saveError={collection.saveError}
		canUpload={Object.keys(layers.data).length > 0}
		onfiles={handleFiles}
		onremovetrack={(id) => collection.removeTrack(id)}
		onreset={() => collection.reset()}
		onfocus={(target) => mapRef?.focus(target)}
		ondismisserrors={() => (errors = [])}
	/>
</main>
