import type {
	Feature,
	FeatureCollection,
	LineString,
	MultiLineString,
	MultiPolygon,
	Polygon
} from 'geojson';

export type TrackGeometry = LineString | MultiLineString;
export type TrackCollection = FeatureCollection<TrackGeometry>;

export type BoundaryProperties = {
	/** OSM relation id, prefixed: "r12345" */
	id: string;
	name: string;
	name_sv?: string;
	name_en?: string;
	/** Official code, e.g. Finnish kuntanumero */
	ref?: string;
	/** Wikidata item id, e.g. "Q1757" */
	wikidata?: string;
	level: number;
	country: string;
};

export type BoundaryFeature = Feature<Polygon | MultiPolygon, BoundaryProperties>;
export type BoundaryCollection = FeatureCollection<Polygon | MultiPolygon, BoundaryProperties>;

/** A synced activity as served by /api/tracks (only activities with GPS). */
export type RemoteActivity = {
	id: string;
	name: string;
	type: string;
	startTime: string;
	distance?: number;
	boundaryIds: string[];
};

export type RemoteConnectorData = {
	id: string;
	name: string;
	syncedAt: string | null;
	activities: RemoteActivity[];
};

/** A boundary dataset (country + OSM admin level) as listed by /api/boundaries. */
export type LayerInfo = {
	/** e.g. "FI-8" */
	id: string;
	country: string;
	level: number;
	label: string;
	/** Plural noun for counts, e.g. "municipalities". */
	unit: string;
	/** Number of areas, if known (unknown for not-yet-fetched defaults). */
	features: number | null;
	/** Changes when the layer's data changes; areas collected against another version are stale. */
	version: string;
	/** Deployment (boundary store) only: 'refreshing' while fetched in the background. */
	status?: 'ready' | 'refreshing' | 'error';
	/** Deployment only: whether stored data exists (it may be refreshing or have failed since). */
	hasData?: boolean;
	/** Deployment only: why the last background refresh failed. */
	error?: string;
};

/** State of the server's background collector, pushed to the browser over /api/events. */
export type CollectorState =
	| { state: 'disabled' }
	| { state: 'idle'; processed?: number; changed?: number; finishedAt?: string }
	| { state: 'running'; connector?: string; done: number; total: number; layers: string[] }
	| { state: 'error'; message: string };

/** Events on /api/events. */
export type ServerEvent =
	| { type: 'collection'; data: CollectorState }
	/** Synced activities or their collected areas changed: refetch /api/tracks. */
	| { type: 'tracks'; data: Record<string, never> }
	/** Cached boundary layers changed: refetch /api/boundaries. */
	| { type: 'layers'; data: Record<string, never> };
