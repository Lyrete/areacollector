import { bbox, booleanIntersects, lineString } from '@turf/turf';
import type { BBox, Feature, LineString, MultiPolygon, Polygon } from 'geojson';
import type { TrackCollection } from './types';

type Boundary = Feature<Polygon | MultiPolygon, { id: string }>;
type IndexedBoundary = { id: string; feature: Boundary; bbox: BBox };
type Chunk = { line: Feature<LineString>; bbox: BBox };

/** Points per chunk; long tracks are split so each polygon test only sees nearby segments. */
const CHUNK_SIZE = 200;

export function indexBoundaries(features: Boundary[]): IndexedBoundary[] {
	return features.map((f) => ({ id: f.properties.id, feature: f, bbox: bbox(f) }));
}

/** Returns the ids of all boundaries the track touches. */
export function collect(track: TrackCollection, boundaries: IndexedBoundary[]): string[] {
	const chunks = chunkTrack(track);
	if (chunks.length === 0) return [];
	const trackBox = mergeBoxes(chunks.map((c) => c.bbox));

	const hits: string[] = [];
	for (const b of boundaries) {
		if (!overlaps(trackBox, b.bbox)) continue;
		for (const c of chunks) {
			if (overlaps(c.bbox, b.bbox) && booleanIntersects(c.line, b.feature)) {
				hits.push(b.id);
				break;
			}
		}
	}
	return hits;
}

function chunkTrack(track: TrackCollection): Chunk[] {
	const chunks: Chunk[] = [];
	for (const f of track.features) {
		const parts =
			f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates;
		for (const coords of parts) {
			if (coords.length === 1) coords.push(coords[0]); // a single point still counts
			// Overlap chunks by one point so no segment is lost between them.
			for (let i = 0; i < coords.length - 1; i += CHUNK_SIZE - 1) {
				const slice = coords.slice(i, i + CHUNK_SIZE);
				if (slice.length < 2) continue;
				const line = lineString(slice);
				chunks.push({ line, bbox: bbox(line) });
			}
		}
	}
	return chunks;
}

function overlaps(a: BBox, b: BBox) {
	return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}

function mergeBoxes(boxes: BBox[]): BBox {
	return boxes.reduce((m, b) => [
		Math.min(m[0], b[0]),
		Math.min(m[1], b[1]),
		Math.max(m[2], b[2]),
		Math.max(m[3], b[3])
	]);
}
