<script lang="ts">
	import HeartIcon from '@lucide/svelte/icons/heart';

	const SUPPORT_URL = 'https://buymeacoffee.com/Lyrete';
</script>

<!-- Small link to the author's Buy Me a Coffee page (same as route-analyzer). -->
<a
	href={SUPPORT_URL}
	target="_blank"
	rel="noopener noreferrer external"
	class="flex h-7 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
>
	<HeartIcon class="size-3.5" />
	Support me
</a>
