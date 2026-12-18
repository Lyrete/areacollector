export const APP_TITLE = 'Area collector';

/** Initial map view: [west, south, east, north] (Finland). */
export const MAP_BOUNDS: [number, number, number, number] = [19.0, 59.6, 31.6, 70.1];

/**
 * Layers offered when nothing is cached locally, i.e. in the Vercel deployment. Each one is
 * prerendered at build time (one Overpass query per layer, so every entry adds build time); other
 * layers fall back to a live Overpass query on first request.
 */
export const DEFAULT_LAYERS: { country: string; level: number }[] = [
	{ country: 'FI', level: 8 },
	{ country: 'NO', level: 7 },
	{ country: 'SE', level: 7 }
];

type Label = { label: string; unit: string };

/** Forced names, winning over names derived by `data:fetch` (for fixing an awkward automatic name). */
export const LAYER_LABEL_OVERRIDES: Record<string, Label> = {};

/**
 * Fallback names for layers without a derived name (fetched before names were derived, or served
 * by the live Overpass fallback). Normally `data:fetch` names layers from Wikidata / OSM tags.
 */
export const LAYER_LABELS: Record<string, { label: string; unit: string }> = {
	'FI-4': { label: 'Mainland & Åland', unit: 'areas' },
	'FI-6': { label: 'Regions', unit: 'regions' },
	'FI-7': { label: 'Sub-regions', unit: 'sub-regions' },
	'FI-8': { label: 'Municipalities', unit: 'municipalities' },
	'SE-4': { label: 'Counties', unit: 'counties' },
	'SE-7': { label: 'Municipalities', unit: 'municipalities' },
	'SE-8': { label: 'Districts', unit: 'districts' },
	'NO-4': { label: 'Counties', unit: 'counties' },
	'NO-7': { label: 'Municipalities', unit: 'municipalities' },
	'EE-6': { label: 'Counties', unit: 'counties' },
	'EE-7': { label: 'Municipalities', unit: 'municipalities' }
};

export const layerId = (country: string, level: number) => `${country}-${level}`;

/** Override → derived name (meta file) → fallback table → "Level N". */
export function layerLabel(country: string, level: number, derived?: Label): Label {
	const id = layerId(country, level);
	return (
		LAYER_LABEL_OVERRIDES[id] ??
		derived ??
		LAYER_LABELS[id] ?? { label: `Level ${level}`, unit: 'areas' }
	);
}

/** `version` busts the HTTP cache when a layer is re-fetched. */
export const boundariesUrl = (country: string, level: number, version?: string) =>
	`/api/boundaries/${country}/${level}${version ? `?v=${encodeURIComponent(version)}` : ''}`;
