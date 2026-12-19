import { feature } from 'topojson-client';
import type { GeometryCollection, Topology } from 'topojson-specification';
import type { BoundaryCollection } from './types';

/**
 * Stored layers are TopoJSON: neighbouring boundaries share nearly every edge, which TopoJSON
 * keeps once, and its coordinates are quantized integers. Gzipped, that is 9–19× smaller than
 * the GeoJSON. Everything else in the app works with GeoJSON, decoded from it here.
 */
export type BoundaryTopology = Topology<{ b: GeometryCollection }>;

/** A layer's data as served: TopoJSON (stored layers) or GeoJSON (local files, Overpass, old data). */
export function decodeBoundaries(json: unknown): BoundaryCollection {
	const data = json as { type?: string };
	if (data.type !== 'Topology') return json as BoundaryCollection;
	const topo = json as BoundaryTopology;
	return feature(topo, topo.objects.b) as unknown as BoundaryCollection;
}
