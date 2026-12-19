<script lang="ts">
	import { format } from '#lib/format.svelte.ts';
	import UploadIcon from '@lucide/svelte/icons/upload';
	import XIcon from '@lucide/svelte/icons/x';
	import AlertCircleIcon from '@lucide/svelte/icons/circle-alert';
	import LoaderIcon from '@lucide/svelte/icons/loader-circle';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import * as Card from '#lib/components/ui/card/index.ts';
	import * as Tabs from '#lib/components/ui/tabs/index.ts';
	import * as Alert from '#lib/components/ui/alert/index.ts';
	import * as Tooltip from '#lib/components/ui/tooltip/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Progress } from '#lib/components/ui/progress/index.ts';
	import { ScrollArea } from '#lib/components/ui/scroll-area/index.ts';
	import { Separator } from '#lib/components/ui/separator/index.ts';
	import { APP_TITLE } from '#lib/config.ts';
	import { highlight } from '#lib/highlight.svelte.ts';
	import { HIGHLIGHT_ROW_CLASS } from '#lib/map-style.ts';
	import { cn } from '#lib/utils.ts';
	import { countryName, flag } from '#lib/geo.ts';
	import { layers } from '#lib/layers.svelte.ts';
	import { visits, type CollectedEntry, type StoredTrack } from '#lib/store.svelte.ts';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.ts';
	import { ACCEPTED_TRACK_FILES } from '#lib/tracks.ts';
	import { dev } from '$app/env';
	import { CONNECTORS_ENABLED } from '#lib/features.ts';
	import SupportLink from '#lib/components/SupportLink.svelte';
	import type { CollectorState, RemoteConnectorData } from '#lib/types.ts';

	type Props = {
		collected: Record<string, CollectedEntry>;
		tracks: StoredTrack[];
		connectors: RemoteConnectorData[];
		/** Server-side background collector (synced activities). */
		collector: CollectorState;
		processing: string[];
		errors: string[];
		saveError: string | null;
		/** Uploads need at least one loaded layer to collect against. */
		canUpload: boolean;
		onfiles: (files: File[]) => void;
		onremovetrack: (id: string) => void;
		onreset: () => void;
		onfocus: (target: { boundaryId: string } | { trackId: string }) => void;
		ondismisserrors: () => void;
	};

	let {
		collected,
		tracks,
		connectors,
		collector,
		processing,
		errors,
		saveError,
		canUpload,
		onfiles,
		onremovetrack,
		onreset,
		onfocus,
		ondismisserrors
	}: Props = $props();

	let dragging = $state(false);
	let fileInput: HTMLInputElement;

	const collator = new Intl.Collator(undefined, { sensitivity: 'base' });

	/** Per visible layer: progress and the collected areas, by name or by most visits. */
	const layerRows = $derived(
		layers.visible.map(({ info, data }) => {
			const byVisits = layers.collectedSort === 'visits';
			const items = data.features
				.filter((f) => collected[f.properties.id])
				.map((f) => f.properties)
				.sort(
					(a, b) =>
						(byVisits ? visits(collected[b.id]) - visits(collected[a.id]) : 0) ||
						collator.compare(a.name, b.name)
				);
			const total = data.features.length;
			return { info, items, total, pct: total ? (items.length / total) * 100 : 0 };
		})
	);
	const collectedCount = $derived(layerRows.reduce((n, r) => n + r.items.length, 0));
	const sortedTracks = $derived([...tracks].sort((a, b) => b.date.localeCompare(a.date)));

	function onDrop(e: DragEvent) {
		e.preventDefault();
		dragging = false;
		if (canUpload && e.dataTransfer?.files.length) onfiles([...e.dataTransfer.files]);
	}

	function onInput(e: Event) {
		const input = e.currentTarget as HTMLInputElement;
		if (input.files?.length) onfiles([...input.files]);
		input.value = '';
	}

	function confirmReset() {
		if (confirm('Remove all uploaded tracks?')) onreset();
	}
</script>

<Card.Root
	class="absolute inset-x-2 bottom-2 z-10 flex h-[55vh] flex-col gap-0 overflow-hidden py-0 shadow-lg md:inset-x-auto md:top-3 md:bottom-auto md:left-3 md:h-[calc(100vh-1.5rem)] md:w-[380px]"
>
	<Card.Header class="gap-3 border-b px-4 py-4">
		<Card.Title class="text-base">{APP_TITLE}</Card.Title>
		{#if layers.catalogueError}
			<p class="text-sm text-destructive">{layers.catalogueError}</p>
		{:else if layerRows.length === 0 && !layers.waiting.length && !layers.failed.length}
			<p class="text-sm text-muted-foreground">
				{layers.catalogue.length
					? 'Loading layers…'
					: 'Pick a boundary layer from the Layers menu.'}
			</p>
		{/if}
		{#each layerRows as row (row.info.id)}
			<div class="space-y-1.5">
				<div class="flex items-baseline justify-between gap-2 text-sm">
					<span class="truncate">
						<span class="mr-1">{flag(row.info.country)}</span>{row.info.label}
						<span class="text-xs text-muted-foreground">{countryName(row.info.country)}</span>
					</span>
					<span class="shrink-0 tabular-nums">
						<strong>{format.count(row.items.length)}</strong>
						<span class="text-muted-foreground">
							/ {format.count(row.total)} · {format.percent(row.pct / 100)}
						</span>
					</span>
				</div>
				<Progress value={row.pct} class="h-1.5" />
			</div>
		{/each}
		{#if layers.failed.length}
			<Alert.Root variant="destructive">
				<AlertCircleIcon />
				<Alert.Title>Boundary data unavailable</Alert.Title>
				<Alert.Description>
					{#each layers.failed as l (l.id)}
						<p>{l.label} ({countryName(l.country)}): {layers.errors[l.id]}</p>
					{/each}
					<p>It's retried automatically; try reloading in a few minutes.</p>
				</Alert.Description>
			</Alert.Root>
		{/if}
		{#if layers.waiting.length}
			<Alert.Root role="status">
				<LoaderIcon class="animate-spin" />
				<Alert.Title>Updating boundary data</Alert.Title>
				<Alert.Description>
					<p>
						Fetching {layers.waiting
							.map((l) => `${l.label} (${countryName(l.country)})`)
							.join(', ')} from OpenStreetMap. This takes a minute or two after an update; the map fills
						in when it's done.
					</p>
				</Alert.Description>
			</Alert.Root>
		{/if}
	</Card.Header>

	<div class="space-y-3 px-4 pt-4">
		<div
			role="region"
			aria-label="Upload tracks"
			class="flex flex-col items-center gap-2 rounded-lg border-2 border-dashed px-4 py-4 text-center transition-colors {dragging
				? 'border-primary bg-muted'
				: 'border-border'}"
			ondragover={(e) => {
				e.preventDefault();
				dragging = true;
			}}
			ondragleave={() => (dragging = false)}
			ondrop={onDrop}
		>
			<Button variant="outline" size="sm" disabled={!canUpload} onclick={() => fileInput.click()}>
				<UploadIcon />
				Choose tracks
			</Button>
			<span class="text-xs text-muted-foreground">or drop GPX, KML, TCX or GeoJSON files here</span>
			<input
				bind:this={fileInput}
				type="file"
				class="sr-only"
				multiple
				accept={ACCEPTED_TRACK_FILES}
				onchange={onInput}
			/>
		</div>

		{#if processing.length}
			<p class="flex items-center gap-1.5 text-xs text-muted-foreground">
				<RefreshCwIcon class="size-3 animate-spin" /> Processing {processing.join(', ')}…
			</p>
		{/if}
		{#if errors.length || saveError}
			<Alert.Root variant="destructive">
				<AlertCircleIcon />
				<Alert.Title>Something went wrong</Alert.Title>
				<Alert.Description>
					{#if saveError}<p>{saveError}</p>{/if}
					{#each errors as err, i (i)}<p>{err}</p>{/each}
				</Alert.Description>
				{#if errors.length}
					<Alert.Action>
						<Button variant="ghost" size="xs" onclick={ondismisserrors}>Dismiss</Button>
					</Alert.Action>
				{/if}
			</Alert.Root>
		{/if}

		{#if CONNECTORS_ENABLED}
			<div class="rounded-lg bg-muted/60 px-3 py-2 text-sm">
				<div class="mb-1 text-xs font-medium text-muted-foreground">Connectors</div>
				{#if connectors.length === 0}
					<p class="text-xs text-muted-foreground">
						No synced activities. Run <code class="rounded bg-background px-1">
							pnpm connector:sync intervals
						</code>.
					</p>
				{/if}
				{#each connectors as c (c.id)}
					<div class="flex items-center justify-between gap-2">
						<span>{c.name}</span>
						<span class="flex items-center gap-1.5 text-xs text-muted-foreground">
							<Badge variant="secondary" class="tabular-nums">
								{format.count(c.activities.length)} activities
							</Badge>
							{#if c.syncedAt}synced {format.date(c.syncedAt)}{/if}
						</span>
					</div>
				{/each}
				{#if collector.state === 'running'}
					<div class="mt-2 space-y-1">
						<p class="flex items-center gap-1.5 text-xs text-muted-foreground">
							<RefreshCwIcon class="size-3 animate-spin" />
							Collecting areas ({collector.layers.join(', ')})
							<span class="ml-auto tabular-nums">
								{format.count(collector.done)}/{format.count(collector.total)}
							</span>
						</p>
						<Progress
							value={collector.total ? (collector.done / collector.total) * 100 : 0}
							class="h-1"
						/>
					</div>
				{:else if collector.state === 'error'}
					<p class="mt-2 text-xs text-destructive">Collecting failed: {collector.message}</p>
				{/if}
			</div>
		{/if}
	</div>

	<Tabs.Root value="collected" class="mt-3 flex min-h-0 flex-1 flex-col gap-0">
		<Tabs.List class="mx-4">
			<Tabs.Trigger value="collected">Collected ({format.count(collectedCount)})</Tabs.Trigger>
			<Tabs.Trigger value="tracks">Tracks ({format.count(tracks.length)})</Tabs.Trigger>
		</Tabs.List>

		<Tabs.Content value="collected" class="flex min-h-0 flex-1 flex-col">
			<ScrollArea class="min-h-0 flex-1">
				<div class="px-2 py-2">
					{#if collectedCount === 0}
						<p class="px-2 py-4 text-sm text-muted-foreground">
							Nothing yet. Add a track to start collecting.
						</p>
					{:else}
						<div class="flex justify-end px-2 pb-1">
							<ToggleGroup.Root
								type="single"
								variant="outline"
								size="sm"
								aria-label="Sort collected areas"
								value={layers.collectedSort}
								onValueChange={(v) => {
									// A single toggle group reports '' when the active item is clicked again.
									if (v === 'name' || v === 'visits') layers.setCollectedSort(v);
								}}
							>
								<ToggleGroup.Item value="name" class="h-7 px-2 text-xs">A–Z</ToggleGroup.Item>
								<ToggleGroup.Item value="visits" class="h-7 px-2 text-xs">
									Most visited
								</ToggleGroup.Item>
							</ToggleGroup.Root>
						</div>
					{/if}
					{#each layerRows.filter((r) => r.items.length) as row (row.info.id)}
						{#if layerRows.length > 1}
							<div class="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">
								{flag(row.info.country)}
								{row.info.label}
							</div>
						{/if}
						{#each row.items as p (p.id)}
							<Button
								variant="ghost"
								size="sm"
								class={cn(
									'w-full justify-between font-normal',
									highlight.boundaryId === p.id && HIGHLIGHT_ROW_CLASS
								)}
								onclick={() => onfocus({ boundaryId: p.id })}
								onmouseenter={() => highlight.set(p.id)}
								onmouseleave={() => highlight.clear(p.id)}
								onfocus={() => highlight.set(p.id)}
								onblur={() => highlight.clear(p.id)}
							>
								<span class="truncate">{p.name}</span>
								<span class="flex shrink-0 items-center gap-2">
									<Badge variant="secondary" class="tabular-nums" title="Tracks through this area">
										{format.visits(visits(collected[p.id]))}
									</Badge>
									<span class="hidden text-xs text-muted-foreground tabular-nums sm:inline">
										{format.date(collected[p.id].firstDate)}
									</span>
								</span>
							</Button>
						{/each}
					{/each}
				</div>
			</ScrollArea>
		</Tabs.Content>

		<Tabs.Content value="tracks" class="flex min-h-0 flex-1 flex-col">
			<ScrollArea class="min-h-0 flex-1">
				<div class="px-2 py-2">
					{#if sortedTracks.length === 0}
						<p class="px-2 py-4 text-sm text-muted-foreground">No tracks uploaded.</p>
					{/if}
					{#each sortedTracks as t (t.id)}
						<div class="group flex items-center rounded-md hover:bg-muted">
							<button
								class="min-w-0 flex-1 px-2 py-1.5 text-left text-sm"
								onclick={() => onfocus({ trackId: t.id })}
							>
								<span class="block truncate">{t.name}</span>
								<span class="text-xs text-muted-foreground">
									<span
										class={cn(t.dateSource && t.dateSource !== 'track' && 'italic')}
										title={t.dateSource === 'file'
											? 'Date of the file (the track has no times)'
											: t.dateSource === 'upload'
												? 'Upload date (no date in the track or file)'
												: undefined}
									>
										{format.date(t.date)}
									</span>
									· {format.count(t.boundaryIds.length)} areas
								</span>
							</button>
							<Tooltip.Root>
								<Tooltip.Trigger>
									{#snippet child({ props })}
										<Button
											{...props}
											variant="ghost"
											size="icon-sm"
											class="mr-1 text-muted-foreground hover:text-destructive md:opacity-0 md:group-hover:opacity-100"
											aria-label="Remove track {t.name}"
											onclick={() => onremovetrack(t.id)}
										>
											<XIcon />
										</Button>
									{/snippet}
								</Tooltip.Trigger>
								<Tooltip.Content>Remove track</Tooltip.Content>
							</Tooltip.Root>
						</div>
					{/each}
				</div>
			</ScrollArea>
			{#if tracks.length}
				<Separator />
				<div class="flex justify-end px-3 py-2">
					<Button variant="ghost" size="xs" class="text-muted-foreground" onclick={confirmReset}>
						Remove all uploads
					</Button>
				</div>
			{/if}
		</Tabs.Content>
	</Tabs.Root>
	<!-- Not needed while developing. -->
	{#if !dev}
		<Separator />
		<div class="flex justify-end px-2 py-1">
			<SupportLink />
		</div>
	{/if}
</Card.Root>
