import { gpx, kml, tcx } from '@tmcw/togeojson';
import type { Feature, FeatureCollection, Geometry } from 'geojson';
import type { TrackCollection, TrackGeometry } from './types';

export type { TrackCollection, TrackGeometry };

export type ParsedTrack = {
	name: string;
	/** ISO timestamp of the track start, if the file has one. */
	time?: string;
	lines: TrackCollection;
};

export const ACCEPTED_TRACK_FILES = '.gpx,.kml,.tcx,.geojson,.json';

/** Parses a GPX/KML/TCX/GeoJSON file into line features. Must run on the main thread (DOMParser). */
export async function parseTrackFile(file: File): Promise<ParsedTrack> {
	const text = await file.text();
	const ext = file.name.toLowerCase().split('.').pop();

	let fc: FeatureCollection;
	if (ext === 'geojson' || ext === 'json') {
		const json = JSON.parse(text);
		fc = json.type === 'FeatureCollection' ? json : { type: 'FeatureCollection', features: [json] };
	} else {
		const doc = new DOMParser().parseFromString(text, 'text/xml');
		if (doc.querySelector('parsererror')) throw new Error(`${file.name} is not valid XML`);
		const convert = ext === 'kml' ? kml : ext === 'tcx' ? tcx : gpx;
		fc = convert(doc) as FeatureCollection;
	}

	const lines = fc.features.filter(isLine);
	if (lines.length === 0) throw new Error(`${file.name} contains no tracks or routes`);

	const props = (lines[0].properties ?? {}) as Record<string, unknown>;
	const times = (props.coordinateProperties as { times?: unknown } | undefined)?.times;
	const firstTime = Array.isArray(times) ? (times.flat()[0] as string | undefined) : undefined;

	return {
		name: (typeof props.name === 'string' && props.name) || file.name.replace(/\.[^.]+$/, ''),
		time: (typeof props.time === 'string' && props.time) || firstTime,
		lines: {
			type: 'FeatureCollection',
			// Drop bulky per-point properties (times, heart rate…), keep geometry only.
			features: lines.map((f) => ({ type: 'Feature', properties: {}, geometry: f.geometry }))
		}
	};
}

function isLine(f: Feature<Geometry | null>): f is Feature<TrackGeometry> {
	return f.geometry?.type === 'LineString' || f.geometry?.type === 'MultiLineString';
}
