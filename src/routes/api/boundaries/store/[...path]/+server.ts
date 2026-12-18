import { error } from '@sveltejs/kit';
import { isFsStore, storeFromEnv } from '#lib/server/boundary-store.ts';
import type { RequestHandler } from './$types';

/** Serves data files of the local folder store (BOUNDARY_STORE_DIR, for testing). Blob serves its own. */
export const GET: RequestHandler = async ({ params }) => {
	const store = storeFromEnv();
	if (!isFsStore(store)) error(404, 'Not found');
	const body = await store.readData(params.path);
	if (!body) error(404, 'Not found');
	return new Response(new Uint8Array(body), {
		headers: {
			'content-type': 'application/geo+json',
			'cache-control': 'public, max-age=31536000, immutable'
		}
	});
};
