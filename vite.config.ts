import adapter from '@sveltejs/adapter-vercel';
import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [
		tailwindcss(),
		sveltekit({
			adapter: adapter(),
			// Prerendered boundary layers are Overpass queries: run two at a time (Overpass allows
			// a couple of concurrent queries per client; more just get rate-limited and retried).
			prerender: { concurrency: 2 }
		})
	],
	build: {
		rolldownOptions: {
			output: {
				codeSplitting: {
					// MapLibre (~1.1 MB minified, prebuilt) in its own long-cached chunk: app changes
					// don't re-download it, and our own chunks stay small.
					groups: [{ name: 'maplibre', test: /node_modules[\\/]maplibre-gl[\\/]/ }]
				}
			}
		},
		// Above MapLibre's chunk (~1,130 kB); anything else this big is worth a look.
		chunkSizeWarningLimit: 1200
	}
});
