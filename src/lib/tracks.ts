import { gpx, kml, tcx } from '@tmcw/togeojson';
import type { Feature, FeatureCollection, Geometry } from 'geojson';
import type { TrackCollection, TrackGeometry } from './types';

export type { TrackCollection, TrackGeometry };

export type TimeSource = 'track' | 'file' | 'upload';

export type ParsedTrack = {
	name: string;
	/** ISO timestamp of the track start: from the track, else the file's modified date. */
	time?: string;
	/** Where `time` came from ('upload': neither, so the upload time stands in). */
	timeSource: TimeSource;
	lines: TrackCollection;
};

export const ACCEPTED_TRACK_FILES = '.gpx,.kml,.tcx,.geojson,.json';

/** Parses a GPX/KML/TCX/GeoJSON file into line features. Must run on the main thread (DOMParser). */
export async function parseTrackFile(file: File): Promise<ParsedTrack> {
	const text = await file.text();
	const ext = file.name.toLowerCase().split('.').pop();

	let fc: FeatureCollection;
	let doc: Document | undefined;
	if (ext === 'geojson' || ext === 'json') {
		const json = JSON.parse(text);
		fc = json.type === 'FeatureCollection' ? json : { type: 'FeatureCollection', features: [json] };
	} else {
		doc = new DOMParser().parseFromString(text, 'text/xml');
		if (doc.querySelector('parsererror')) throw new Error(`${file.name} is not valid XML`);
		const convert = ext === 'kml' ? kml : ext === 'tcx' ? tcx : gpx;
		fc = convert(doc) as FeatureCollection;
	}

	const lines = fc.features.filter(isLine);
	if (lines.length === 0) throw new Error(`${file.name} contains no tracks or routes`);

	const props = (lines[0].properties ?? {}) as Record<string, unknown>;
	const own = trackTime(lines, doc);
	const fileTime = file.lastModified > 0 ? validTime(file.lastModified) : undefined;

	return {
		name: (typeof props.name === 'string' && props.name) || file.name.replace(/\.[^.]+$/, ''),
		time: own ?? fileTime,
		timeSource: own ? 'track' : fileTime ? 'file' : 'upload',
		lines: {
			type: 'FeatureCollection',
			// Drop bulky per-point properties (times, heart rate…), keep geometry only.
			features: lines.map((f) => ({ type: 'Feature', properties: {}, geometry: f.geometry }))
		}
	};
}

/** An ISO time for a date value, if it is one (and not obviously bogus, like a zero date). */
function validTime(value: unknown): string | undefined {
	if (typeof value !== 'string' && typeof value !== 'number') return undefined;
	if (typeof value === 'string' && !value.trim()) return undefined;
	const ms = typeof value === 'number' ? value : Date.parse(value);
	return Number.isFinite(ms) && ms > Date.UTC(1990, 0, 1) ? new Date(ms).toISOString() : undefined;
}

/** Feature properties that may hold the track's time: GPX, KML (TimeStamp, TimeSpan), GeoJSON. */
const TIME_PROPERTIES = ['time', 'timestamp', 'date', 'startTime', 'start_time', 'start_date'];

/**
 * The track's own start time: its points' times (the first one set), then a time on the track
 * (GPX <time>, KML TimeStamp / TimeSpan, common GeoJSON properties), then the file's metadata
 * (GPX <metadata><time>, TCX activity Id or first lap's StartTime).
 */
function trackTime(lines: Feature<TrackGeometry>[], doc?: Document): string | undefined {
	for (const f of lines) {
		const times = (f.properties?.coordinateProperties as { times?: unknown } | undefined)?.times;
		if (!Array.isArray(times)) continue;
		for (const t of times.flat(2)) {
			const time = validTime(t);
			if (time) return time;
		}
	}
	for (const f of lines) {
		const p = (f.properties ?? {}) as Record<string, unknown>;
		const span = p.timespan as { begin?: unknown } | undefined;
		for (const value of [...TIME_PROPERTIES.map((k) => p[k]), span?.begin]) {
			const time = validTime(value);
			if (time) return time;
		}
	}
	if (!doc) return undefined;
	const text = (selector: string) => doc.querySelector(selector)?.textContent?.trim();
	return (
		validTime(text('metadata > time')) ??
		validTime(text('Activity > Id')) ??
		validTime(doc.querySelector('Lap[StartTime]')?.getAttribute('StartTime'))
	);
}

function isLine(f: Feature<Geometry | null>): f is Feature<TrackGeometry> {
	return f.geometry?.type === 'LineString' || f.geometry?.type === 'MultiLineString';
}
