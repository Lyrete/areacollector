import { readFile } from 'node:fs/promises';
import { combinedPath, listConnectorDirs } from '#lib/server/connectors/storage.ts';
import type { RequestHandler } from './$types';

/** All synced tracks (simplified) as one FeatureCollection, for drawing. */
export const GET: RequestHandler = async () => {
	const features: unknown[] = [];
	for (const id of await listConnectorDirs()) {
		try {
			const fc = JSON.parse(await readFile(combinedPath(id), 'utf8'));
			features.push(...fc.features);
		} catch {
			// not synced yet
		}
	}
	return new Response(JSON.stringify({ type: 'FeatureCollection', features }), {
		headers: { 'content-type': 'application/geo+json', 'cache-control': 'no-store' }
	});
};
