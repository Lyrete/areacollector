<script lang="ts">
	import SettingsIcon from '@lucide/svelte/icons/settings';
	import SunIcon from '@lucide/svelte/icons/sun';
	import MoonIcon from '@lucide/svelte/icons/moon';
	import MonitorIcon from '@lucide/svelte/icons/monitor';
	import * as Popover from '#lib/components/ui/popover/index.ts';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { theme, type ThemePreference } from '#lib/theme.svelte.ts';
	import { format, FORMAT_CHOICES } from '#lib/format.svelte.ts';

	const themes: { value: ThemePreference; label: string; icon: typeof SunIcon }[] = [
		{ value: 'light', label: 'Light', icon: SunIcon },
		{ value: 'dark', label: 'Dark', icon: MoonIcon },
		{ value: 'system', label: 'System', icon: MonitorIcon }
	];
</script>

<!-- Mounted inside a MapLibre control group, so the trigger is styled like the zoom buttons. -->
<Popover.Root>
	<Popover.Trigger aria-label="Settings" title="Settings" class="settings-trigger">
		<SettingsIcon class="mx-auto size-4" />
	</Popover.Trigger>
	<Popover.Content side="left" align="end" class="w-64">
		<div class="flex flex-col gap-4">
			<h2 class="text-sm font-medium">Settings</h2>
			<!-- One section per setting; more will be added here. -->
			<section class="flex flex-col gap-2">
				<h3 id="settings-theme" class="text-xs text-muted-foreground">Theme</h3>
				<ToggleGroup.Root
					type="single"
					variant="outline"
					size="sm"
					class="w-full"
					aria-labelledby="settings-theme"
					value={theme.preference}
					onValueChange={(v) => {
						// A single toggle group reports '' when the active item is clicked again.
						if (v) theme.set(v as ThemePreference);
					}}
				>
					{#each themes as t (t.value)}
						<ToggleGroup.Item value={t.value} class="flex-1 gap-1.5" aria-label={t.label}>
							<t.icon />
							{t.label}
						</ToggleGroup.Item>
					{/each}
				</ToggleGroup.Root>
			</section>
			<section class="flex flex-col gap-2">
				<h3 id="settings-format" class="text-xs text-muted-foreground">Number &amp; date format</h3>
				<Select.Root
					type="single"
					value={format.preference}
					onValueChange={(v) => v && format.set(v)}
				>
					<Select.Trigger class="w-full" aria-labelledby="settings-format">
						{FORMAT_CHOICES.find((c) => c.value === format.preference)?.label}
						<span class="ml-auto text-xs text-muted-foreground tabular-nums">
							{format.sample(format.preference)}
						</span>
					</Select.Trigger>
					<Select.Content>
						{#each FORMAT_CHOICES as choice (choice.value)}
							<Select.Item value={choice.value} label={choice.label}>
								{choice.label}
								<span class="ml-auto pl-3 text-xs text-muted-foreground tabular-nums">
									{format.sample(choice.value)}
								</span>
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</section>
		</div>
	</Popover.Content>
</Popover.Root>
