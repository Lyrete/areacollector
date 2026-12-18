<script lang="ts">
	import '../app.css';
	import * as Tooltip from '#lib/components/ui/tooltip/index.ts';

	let { children } = $props();
</script>

<Tooltip.Provider>
	{@render children()}
</Tooltip.Provider>
