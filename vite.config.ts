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
	]
});
