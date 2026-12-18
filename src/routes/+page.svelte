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

	let processing = $state<string[]>([]);
	let errors = $state<string[]>([]);
	let mapRef: ReturnType<typeof Map> | undefined = $state();
	const collector = new Collector();
	/** Layer versions indexed in the worker. */
	const workerLayers: Record<string, string> = {};

	onMount(() => {
		// Each layer is indexed in the worker as it (re)loads; uploaded tracks are then collected
		// against that layer only if they haven't been collected against this version yet.
		layers.onLoaded = (id, data, version) => {
			collector.addLayer(id, data);
			workerLayers[id] = version;
			for (const t of collection.tracks) {
				if (pendingLayers(t.areas, [{ id, version }]).length === 0) continue;
				collector
					.collect($state.snapshot(t.lines), [id])
					.then((ids) => collection.setLayerAreas(t.id, id, version, ids[id] ?? []))
					.catch((e) => console.warn(`Could not collect ${t.name} against ${id}`, e));
			}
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
			collector.destroy();
		};
	});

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
