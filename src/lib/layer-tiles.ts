/**
 * Boundary layers reach the map as vector tiles cut in the collect worker (collect.worker.ts) and
 * served to MapLibre through a custom protocol. MapLibre then parses only the tiles it shows, in
 * its own worker: neither the GeoJSON nor its geometry passes through the page's main thread.
 * (Given GeoJSON, MapLibre serializes all of it on the main thread; given a URL, its worker sends
 * all of it back to the main thread.)
 */

export const TILE_PROTOCOL = 'boundaries';
/** The tile layer name inside each tile. */
export const TILE_LAYER = 'b';
/** Deeper zooms reuse these tiles (overzoomed); ~2 m precision at this zoom is plenty. */
export const TILE_MAX_ZOOM = 12;
export const TILE_EXTENT = 4096;

/** The tile URL template of a layer (the same across versions: updates refresh the tiles). */
export const tileUrl = (layerId: string) => `${TILE_PROTOCOL}://${layerId}/{z}/{x}/{y}`;

export function parseTileUrl(url: string) {
	const m = /^boundaries:\/\/([^/]+)\/(\d+)\/(\d+)\/(\d+)$/.exec(url);
	return m ? { layerId: m[1], z: Number(m[2]), x: Number(m[3]), y: Number(m[4]) } : null;
}
