<script lang="ts">
	import LayersIcon from '@lucide/svelte/icons/layers';
	import ChevronDownIcon from '@lucide/svelte/icons/chevron-down';
	import LoaderIcon from '@lucide/svelte/icons/loader-circle';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import XIcon from '@lucide/svelte/icons/x';
	import * as Card from '#lib/components/ui/card/index.ts';
	import * as Popover from '#lib/components/ui/popover/index.ts';
	import * as Collapsible from '#lib/components/ui/collapsible/index.ts';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button, buttonVariants } from '#lib/components/ui/button/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { ScrollArea } from '#lib/components/ui/scroll-area/index.ts';
	import { Separator } from '#lib/components/ui/separator/index.ts';
	import { countryName, flag } from '#lib/geo.ts';
	import { layers } from '#lib/layers.svelte.ts';
	import { format } from '#lib/format.svelte.ts';
	import type { CollectedEntry } from '#lib/store.svelte.ts';
	import type { LayerInfo } from '#lib/types.ts';

	type Props = {
		collected: Record<string, CollectedEntry>;
		/** Whether any connector has synced tracks (hides the overlay toggle otherwise). */
		hasSyncedTracks: boolean;
	};

	let { collected, hasSyncedTracks }: Props = $props();

	const byCountry = $derived.by(() => {
		const groups: Record<string, LayerInfo[]> = {};
		for (const l of layers.catalogue) (groups[l.country] ??= []).push(l);
		return Object.entries(groups).sort(([a], [b]) => countryName(a).localeCompare(countryName(b)));
	});

	let open = $state(false);
	/** Layers that were new when the menu was opened; badged until it closes. */
	let highlight = $state<string[]>([]);

	const MAX_LISTED = 3;

	function onOpenChange(isOpen: boolean) {
		if (isOpen) {
			highlight = layers.newLayers.map((l) => l.id);
			layers.markSeen();
		} else {
			highlight = [];
		}
	}

	function showNewLayers() {
		open = true;
		onOpenChange(true); // bits-ui only calls onOpenChange for changes it makes itself
	}

	function countLabel(id: string) {
		const s = layers.stats(id, collected);
		if (s.total === null) return null;
		return s.collected === null
			? format.count(s.total)
			: `${format.count(s.collected)}/${format.count(s.total)}`;
	}
</script>

<div class="absolute top-3 right-3 z-10 flex items-start gap-2">
	{#if layers.newLayers.length && !open}
		<Card.Root
			role="status"
			class="hidden w-64 gap-2 px-3 py-3 shadow-md animate-in fade-in slide-in-from-right-2 sm:flex"
		>
			<div class="flex items-start gap-2">
				<SparklesIcon class="mt-0.5 size-4 shrink-0 text-primary" />
				<div class="min-w-0 flex-1">
					<p class="text-sm font-medium">New layers available</p>
					<ul class="mt-1 space-y-0.5 text-xs text-muted-foreground">
						{#each layers.newLayers.slice(0, MAX_LISTED) as layer (layer.id)}
							<li class="truncate">
								{flag(layer.country)}
								{layer.label} · {countryName(layer.country)}
							</li>
						{/each}
						{#if layers.newLayers.length > MAX_LISTED}
							<li>+{layers.newLayers.length - MAX_LISTED} more</li>
						{/if}
					</ul>
				</div>
				<Button
					variant="ghost"
					size="icon-xs"
					class="-mt-1 -mr-1 text-muted-foreground"
					aria-label="Dismiss"
					onclick={() => layers.markSeen()}
				>
					<XIcon />
				</Button>
			</div>
			<Button size="xs" class="self-end" onclick={showNewLayers}>Show</Button>
		</Card.Root>
	{/if}

	<Popover.Root bind:open {onOpenChange}>
		<Popover.Trigger
			class="{buttonVariants({ variant: 'outline' })} relative bg-background/95 shadow-sm"
			aria-label="Map layers"
		>
			<LayersIcon />
			Layers
			{#if layers.newLayers.length}
				<span
					class="absolute -top-1 -right-1 size-2.5 rounded-full border-2 border-background bg-primary"
					aria-hidden="true"
				></span>
			{/if}
		</Popover.Trigger>
		<Popover.Content align="end" class="w-80 p-0">
			<!-- The viewport inherits the max-height, so the ScrollArea scrolls instead of growing. -->
			<ScrollArea
				class="max-h-[min(70vh,calc(var(--bits-popover-content-available-height)-0.5rem))] [&>[data-slot=scroll-area-viewport]]:max-h-[inherit]"
			>
				<div class="p-3">
					<h3 class="mb-2 text-xs font-medium text-muted-foreground">Boundaries</h3>
					{#if layers.catalogueError}
						<p class="text-sm text-destructive">{layers.catalogueError}</p>
					{:else if byCountry.length === 0}
						<p class="text-sm text-muted-foreground">
							No boundaries cached. Run <code class="rounded bg-muted px-1">
								pnpm data:fetch FI 8
							</code>.
						</p>
					{/if}
					{#each byCountry as [country, countryLayers] (country)}
						<Collapsible.Root open class="mb-1">
							<Collapsible.Trigger
								class="group flex w-full items-center gap-2 rounded-md px-1 py-1.5 text-sm font-medium hover:bg-muted"
							>
								<span class="text-base leading-none">{flag(country)}</span>
								<span class="flex-1 text-left">{countryName(country)}</span>
								<ChevronDownIcon
									class="size-4 text-muted-foreground transition-transform group-data-[state=closed]:-rotate-90"
								/>
							</Collapsible.Trigger>
							<Collapsible.Content>
								{#if countryLayers.length > 1}
									<p class="pb-0.5 pl-7 text-xs text-muted-foreground">One at a time</p>
								{/if}
								{#each countryLayers as layer (layer.id)}
									{@const count = countLabel(layer.id)}
									<div class="flex items-center gap-2 py-1 pr-1 pl-7">
										<Checkbox
											id="layer-{layer.id}"
											checked={layers.isEnabled(layer.id)}
											onCheckedChange={(v) => layers.setEnabled(layer.id, v === true)}
										/>
										<Label for="layer-{layer.id}" class="flex-1 cursor-pointer font-normal">
											{layer.label}
											<span class="text-xs text-muted-foreground">level {layer.level}</span>
											{#if highlight.includes(layer.id)}
												<Badge variant="outline" class="ml-1 h-4 px-1 text-[10px]">New</Badge>
											{/if}
										</Label>
										<!-- A reload of shown data is silent: the spinner is for a first load. -->
										{#if layers.loading[layer.id] && !layers.data[layer.id]}
											<LoaderIcon class="size-3.5 animate-spin text-muted-foreground" />
										{:else if layers.waiting.some((w) => w.id === layer.id)}
											<LoaderIcon
												class="size-3.5 animate-spin text-muted-foreground"
												aria-label="Updating from OpenStreetMap"
											/>
										{:else if layers.errors[layer.id]}
											<Badge variant="destructive" title={layers.errors[layer.id]}>error</Badge>
										{:else if count}
											<Badge variant="secondary" class="tabular-nums">{count}</Badge>
										{/if}
									</div>
								{/each}
							</Collapsible.Content>
						</Collapsible.Root>
					{/each}
				</div>
				<Separator />
				<div class="space-y-2 p-3">
					<h3 class="text-xs font-medium text-muted-foreground">Overlays</h3>
					<div class="flex items-center gap-2">
						<Checkbox
							id="overlay-uploaded"
							checked={layers.showUploadedTracks}
							onCheckedChange={(v) => layers.setOverlay('showUploadedTracks', v === true)}
						/>
						<Label for="overlay-uploaded" class="cursor-pointer font-normal">
							<span class="inline-block h-0.5 w-4 rounded bg-rose-600"></span> Uploaded tracks
						</Label>
					</div>
					{#if hasSyncedTracks}
						<div class="flex items-center gap-2">
							<Checkbox
								id="overlay-synced"
								checked={layers.showSyncedTracks}
								onCheckedChange={(v) => layers.setOverlay('showSyncedTracks', v === true)}
							/>
							<Label for="overlay-synced" class="cursor-pointer font-normal">
								<span class="inline-block h-0.5 w-4 rounded bg-blue-600"></span> Synced tracks
							</Label>
						</div>
					{/if}
				</div>
			</ScrollArea>
		</Popover.Content>
	</Popover.Root>
</div>
