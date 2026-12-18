import type { Position } from 'geojson';
import type { TrackCollection } from '../../types';
import { createHttpClient } from './http';
import type { ActivitySummary, Connector } from './types';

/**
 * intervals.icu connector.
 * Docs: https://forum.intervals.icu/t/api-access-to-intervals-icu/609
 * Auth is HTTP Basic with username "API_KEY" and the personal API key as password.
 * Activities synced from Strava are returned as empty stubs (Strava's terms), so they are skipped.
 */

type IntervalsActivity = {
	id: string;
	name?: string;
	type?: string;
	start_date_local?: string;
	distance?: number | null;
	source?: string;
	stream_types?: string[] | null;
};

export type IntervalsStream = {
	type: string;
	data?: unknown[];
	data2?: unknown[];
};

let client: ReturnType<typeof createHttpClient> | undefined;

function getClient() {
	if (client) return client;
	const key = process.env.INTERVALS_API_KEY;
	if (!key) throw new Error('INTERVALS_API_KEY is not set');
	client = createHttpClient({
		baseUrl: process.env.INTERVALS_BASE_URL || 'https://intervals.icu/api/v1',
		headers: {
			Authorization: 'Basic ' + Buffer.from(`API_KEY:${key}`).toString('base64'),
			// intervals.icu sits behind Cloudflare, which may challenge non-browser user agents.
			'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) areacollector/0.1'
		},
		minIntervalMs: 250 // 4 req/s; the documented limit is 10 req/s per IP
	});
	return client;
}

const athleteId = () => process.env.INTERVALS_ATHLETE_ID || '0';

/** Splits [from, to] (YYYY-MM-DD) into consecutive windows of at most one year. */
function yearWindows(oldest: string, newest: string) {
	const windows: { oldest: string; newest: string }[] = [];
	let start = new Date(oldest + 'T00:00:00Z');
	const end = new Date(newest + 'T00:00:00Z');
	while (start <= end) {
		const next = new Date(start);
		next.setUTCFullYear(next.getUTCFullYear() + 1);
		const windowEnd = new Date(Math.min(next.getTime() - 86_400_000, end.getTime()));
		windows.push({ oldest: ymd(start), newest: ymd(windowEnd) });
		start = next;
	}
	return windows;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

function toSummary(a: IntervalsActivity): ActivitySummary {
	let skip: ActivitySummary['skip'];
	if (a.source === 'STRAVA') skip = 'strava-stub';
	else if (Array.isArray(a.stream_types) && !a.stream_types.includes('latlng')) skip = 'no-gps';
	return {
		id: a.id,
		name: a.name ?? '',
		type: a.type ?? 'Unknown',
		startTime: a.start_date_local ?? '',
		distance: a.distance ?? undefined,
		skip
	};
}

/**
 * Converts an intervals.icu latlng stream into lines: lat in `data`, lng in `data2`.
 * Splits into separate segments at missing points (null / 0,0) so GPS gaps aren't bridged.
 */
export function latlngStreamToLines(stream: IntervalsStream): TrackCollection | null {
	const lats = stream.data ?? [];
	const lngs = stream.data2 ?? [];
	const segments: Position[][] = [];
	let current: Position[] = [];

	for (let i = 0; i < lats.length; i++) {
		const lat = lats[i];
		const lng = lngs[i];
		const valid =
			typeof lat === 'number' &&
			typeof lng === 'number' &&
			!(lat === 0 && lng === 0) &&
			Math.abs(lat) <= 90 &&
			Math.abs(lng) <= 180;
		if (valid) {
			current.push([lng, lat]);
		} else if (current.length) {
			segments.push(current);
			current = [];
		}
	}
	if (current.length) segments.push(current);

	const lines = segments.filter((s) => s.length >= 2);
	if (lines.length === 0) return null;
	return {
		type: 'FeatureCollection',
		features: [
			{
				type: 'Feature',
				properties: {},
				geometry:
					lines.length === 1
						? { type: 'LineString', coordinates: lines[0] }
						: { type: 'MultiLineString', coordinates: lines }
			}
		]
	};
}

export const intervals: Connector = {
	id: 'intervals',
	name: 'intervals.icu',
	env: [
		{
			key: 'INTERVALS_API_KEY',
			description: 'Personal API key from intervals.icu → Settings → Developer Settings',
			required: true
		},
		{
			key: 'INTERVALS_ATHLETE_ID',
			description: 'Athlete id (e.g. i12345); defaults to 0 = the API key owner',
			required: false
		}
	],

	async *listActivities({ oldest, newest }) {
		const http = getClient();
		for (const w of yearWindows(oldest, newest)) {
			const list =
				(await http.getJson<IntervalsActivity[]>(`/athlete/${athleteId()}/activities`, w)) ?? [];
			list.sort((a, b) => (a.start_date_local ?? '').localeCompare(b.start_date_local ?? ''));
			for (const a of list) yield toSummary(a);
		}
	},

	async fetchTrack(activity) {
		const streams = await getClient().getJson<IntervalsStream[]>(
			`/activity/${activity.id}/streams`,
			{ types: 'latlng' },
			{ allow404: true }
		);
		const latlng = streams?.find((s) => s.type === 'latlng');
		return latlng ? latlngStreamToLines(latlng) : null;
	},

	rateLimitRemaining() {
		return client?.remaining ?? null;
	}
};
