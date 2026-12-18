import type { TrackCollection } from '../../types';

export type SkipReason = 'strava-stub' | 'no-gps';

export type ActivitySummary = {
	/** Connector-local id (unique within the connector). */
	id: string;
	name: string;
	type: string;
	/** Local start time, ISO 8601. */
	startTime: string;
	/** Metres. */
	distance?: number;
	/** Set when the listing already tells us there is no usable track. */
	skip?: SkipReason;
};

export type EnvVar = { key: string; description: string; required: boolean };

/**
 * A source of activities (intervals.icu, Strava, Garmin…).
 * Connectors only talk to the remote API; storage is handled by the caller,
 * so the file-based storage can later be swapped for a database.
 */
export interface Connector {
	id: string;
	name: string;
	env: EnvVar[];
	/** Yields activities started between `oldest` and `newest` (YYYY-MM-DD, inclusive), oldest first. */
	listActivities(range: { oldest: string; newest: string }): AsyncIterable<ActivitySummary>;
	/** Returns the activity's GPS track as lines, or null if it has none. */
	fetchTrack(activity: ActivitySummary): Promise<TrackCollection | null>;
	/** API requests left in the current rate-limit window, if the API reports it. */
	rateLimitRemaining?(): number | null;
}
