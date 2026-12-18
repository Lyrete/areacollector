import { json } from '@sveltejs/kit';
import { readFile } from 'node:fs/promises';
import { getConnector } from '#lib/server/connectors/index.ts';
import { listConnectorDirs, manifestPath, type Manifest } from '#lib/server/connectors/storage.ts';
import type { RemoteConnectorData } from '#lib/types.ts';
import type { RequestHandler } from './$types';

/** Lists locally synced activities (with GPS) per connector. Empty when nothing is synced, e.g. on Vercel. */
export const GET: RequestHandler = async () => {
	const result: RemoteConnectorData[] = [];
	for (const id of await listConnectorDirs()) {
		let manifest: Manifest;
		try {
			manifest = JSON.parse(await readFile(manifestPath(id), 'utf8'));
		} catch {
			continue;
		}
		result.push({
			id,
			name: getConnector(id)?.name ?? id,
			syncedAt: manifest.syncedAt,
			activities: Object.entries(manifest.activities)
				.filter(([, a]) => a.status === 'ok')
				.map(([activityId, a]) => ({
					id: activityId,
					name: a.name,
					type: a.type,
					startTime: a.startTime,
					distance: a.distance,
					boundaryIds: a.boundaryIds
				}))
		});
	}
	return json({ connectors: result }, { headers: { 'cache-control': 'no-store' } });
};
