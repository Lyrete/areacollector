/**
 * Builds the deployment's boundary layers from Geofabrik extracts and uploads them to the
 * boundary store (Vercel Blob), as an alternative to the server's Overpass refresh.
 * Runs locally (the extracts are large), normally in Docker: `pnpm data:geofabrik:docker`.
 *
 *   pnpm data:geofabrik                      every layer in the store, plus config.ts DEFAULT_LAYERS
 *   pnpm data:geofabrik FI-8 SE-7            only these layers (FIN-8 or finland-8 work too)
 *   pnpm data:geofabrik --force              rebuild without checking for changes
 *   pnpm data:geofabrik --full               rebuild changed countries from the extract, not by patching
 *   pnpm data:geofabrik --reprocess          rebuild from the stored boundaries, patched to today
 *                                            (downloads only if they can't be used)
 *   pnpm data:geofabrik --check --output f   only decide which layers need a rebuild (JSON to f)
 *   pnpm data:geofabrik FI-8 --input x.pbf   use a local extract instead of downloading
 *   pnpm data:geofabrik --local              also write data/boundaries/<CC>/<LEVEL>.geojson
 *   pnpm data:geofabrik --jobs 1             downloads at a time (default 2; Geofabrik is a free service)
 *   pnpm data:geofabrik --prune-cache        delete downloaded region extracts once their boundaries are kept
 *   pnpm data:geofabrik --delete FI-10       move layers to a backup (deleted/…) the app doesn't see
 *   pnpm data:geofabrik --delete --hard FI-10   delete layers and their backups for good (--yes: no question)
 *
 * Each country's extract is found in Geofabrik's region index (by ISO 3166-1 code).
 *
 * 1. Per country, check Geofabrik's daily diffs since the last build: a rebuild is only needed if
 *    they touch a boundary relation at our levels (or 2, the border), or one of its ways or nodes.
 *    The boundary objects of the last build are kept in the store (boundaries/<CC>/source.osm.pbf).
 * 2. Rebuild from those boundary objects with the diffs applied, if that leaves no boundary
 *    missing a way or node (a change may use objects only the full extract has). Otherwise, and
 *    for first builds, download the extracts into data/geofabrik/, a few at a time.
 *    Countries Geofabrik splits into sub-regions download those instead, and only the regions
 *    around a change when the stored boundaries lack objects it uses (see geofabrik/split.ts).
 * 3. Per country, keep only boundary relations with osmium, assemble them, and process them exactly
 *    like Overpass data.
 *
 * A soft-deleted layer that is built again is restored from its backup instead, if the daily diffs
 * since show no change to it.
 *
 * Store: BLOB_READ_WRITE_TOKEN (Vercel Blob), or BOUNDARY_STORE_DIR (a folder, for testing).
 */
import { existsSync } from 'node:fs';
import { storeFromEnv } from '../src/lib/server/boundary-store';
import { fail, flags } from './geofabrik/context';
import { runDelete } from './geofabrik/delete';
import { runUpdate } from './geofabrik/update';

// The Blob token lives in .env.local (Node's parser handles quoted values; set variables win).
if (existsSync('.env.local')) process.loadEnvFile('.env.local');

if (!storeFromEnv({ explicitToken: true }))
	fail(
		'No boundary store configured. Set BLOB_READ_WRITE_TOKEN (copy it from the Blob store in the Vercel dashboard into .env.local; it is a sensitive variable, so `vercel env pull` cannot fetch it), or BOUNDARY_STORE_DIR for a local folder.'
	);

if (flags.has('--delete')) await runDelete();
else await runUpdate();
