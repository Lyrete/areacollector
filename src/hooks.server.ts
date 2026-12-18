import type { ServerInit } from '@sveltejs/kit/hooks';
import { startCollector } from '#lib/server/collector-service.ts';

export const init: ServerInit = () => {
	// Local mock of a backend worker; on Vercel there's no local data to collect.
	if (!process.env.VERCEL) startCollector();
};
