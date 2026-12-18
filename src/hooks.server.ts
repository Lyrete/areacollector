import type { ServerInit } from '@sveltejs/kit/hooks';
import { building } from '$app/env';
import { startCollector } from '#lib/server/collector-service.ts';

export const init: ServerInit = () => {
	// Local mock of a backend worker; on Vercel there's no local data to collect, and while
	// building (prerendering boundary layers) there's nothing to watch.
	if (!process.env.VERCEL && !building) startCollector();
};
