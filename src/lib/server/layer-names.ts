import type { BoundaryFeature } from '../types';
import type { TagTally } from './boundaries';
import { RetryableError, withRetry } from './retry';

/** A layer's derived display name, stored in data/boundaries/<CC>/<level>.meta.json. */
export type LayerName = {
	/** Menu label, e.g. "Municipalities" */
	label: string;
	/** Plural noun for counts, e.g. "municipalities" */
	unit: string;
	source: 'wikidata' | 'osm-tags';
	/** The Wikidata class (P31) or OSM tag value it came from. */
	class: { id?: string; label: string };
};

export const DEFAULT_WIKIDATA_API_URL = 'https://www.wikidata.org/w/api.php';
const SAMPLE_SIZE = 100;
const BATCH = 50; // wbgetentities limit
const MIN_SHARE = 0.5;

const englishCountry = new Intl.DisplayNames('en', { type: 'region' });

function pluralize(noun: string) {
	// Pluralise the head noun: "regional unit" → "regional units", "district" → "districts".
	if (/[^aeiou]y$/i.test(noun)) return noun.slice(0, -1) + 'ies';
	if (/(s|x|z|ch|sh)$/i.test(noun)) return noun + 'es';
	return noun + 's';
}

/**
 * Turns a class label into menu text: "municipality of Finland" → Municipalities.
 * Drops a trailing "of/in (the) <country>", pluralises the head noun and capitalises.
 */
export function toLayerLabel(raw: string, country: string): { label: string; unit: string } {
	const name = englishCountry.of(country) ?? country;
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	let noun = raw
		.trim()
		.replace(new RegExp(`\\s+(of|in)\\s+(the\\s+)?${escaped}$`, 'i'), '')
		.replace(/_/g, ' ')
		.toLowerCase();
	// "municipality of Finland" style labels without a matching country name: keep the head noun.
	noun = noun.replace(/\s+(of|in)\s+.+$/, '');
	const unit = pluralize(noun);
	return { label: unit.charAt(0).toUpperCase() + unit.slice(1), unit };
}

type FetchLike = typeof fetch;

/** Most common value and its share, or null when nothing reaches MIN_SHARE. */
function majority(counts: Map<string, number>, total: number) {
	let best: [string, number] | null = null;
	for (const entry of counts) if (!best || entry[1] > best[1]) best = entry;
	return best && total > 0 && best[1] / total >= MIN_SHARE ? best[0] : null;
}

async function wikidataGet(
	params: Record<string, string>,
	{ fetch: doFetch = fetch, signal }: { fetch?: FetchLike; signal?: AbortSignal }
) {
	const url = new URL(process.env.WIKIDATA_API_URL || DEFAULT_WIKIDATA_API_URL);
	for (const [k, v] of Object.entries({ format: 'json', ...params })) url.searchParams.set(k, v);
	return withRetry(
		async () => {
			let res: Response;
			try {
				res = await doFetch(url, {
					headers: { 'User-Agent': 'areacollector/0.1', Accept: 'application/json' },
					signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])])
				});
			} catch (e) {
				throw new RetryableError(`Could not reach Wikidata: ${e instanceof Error ? e.message : e}`);
			}
			if (res.status === 429 || res.status >= 500)
				throw new RetryableError(`Wikidata responded ${res.status}`, res.status);
			if (!res.ok) throw new Error(`Wikidata responded ${res.status}`);
			return (await res.json()) as {
				entities?: Record<
					string,
					{
						claims?: Record<string, { mainsnak?: { datavalue?: { value?: { id?: string } } } }[]>;
						labels?: Record<string, { value: string }>;
					}
				>;
			};
		},
		{ attempts: 2, baseDelayMs: 2000, signal }
	);
}

/** Names a layer from its features' Wikidata "instance of" (P31). */
async function fromWikidata(
	features: BoundaryFeature[],
	country: string,
	opts: { fetch?: FetchLike; signal?: AbortSignal }
): Promise<LayerName | null> {
	const ids = [
		...new Set(features.map((f) => f.properties.wikidata).filter((q) => q !== undefined))
	];
	if (ids.length === 0) return null;
	// Spread the sample over the whole layer rather than taking the first N.
	const step = Math.max(1, ids.length / SAMPLE_SIZE);
	const sample = Array.from(
		{ length: Math.min(SAMPLE_SIZE, ids.length) },
		(_, i) => ids[Math.floor(i * step)]
	);

	const classes = new Map<string, number>();
	for (let i = 0; i < sample.length; i += BATCH) {
		const json = await wikidataGet(
			{ action: 'wbgetentities', ids: sample.slice(i, i + BATCH).join('|'), props: 'claims' },
			opts
		);
		for (const entity of Object.values(json.entities ?? {})) {
			// Count each class once per item (an item can be several things).
			const p31 = new Set(
				(entity.claims?.P31 ?? []).map((c) => c.mainsnak?.datavalue?.value?.id).filter(Boolean)
			);
			for (const q of p31) classes.set(q!, (classes.get(q!) ?? 0) + 1);
		}
	}
	const classId = majority(classes, sample.length);
	if (!classId) return null;

	const json = await wikidataGet(
		{ action: 'wbgetentities', ids: classId, props: 'labels', languages: 'en' },
		opts
	);
	const classLabel = json.entities?.[classId]?.labels?.en?.value;
	if (!classLabel) return null;
	return {
		...toLayerLabel(classLabel, country),
		source: 'wikidata',
		class: { id: classId, label: classLabel }
	};
}

/**
 * Derives a display name for a boundary layer: Wikidata P31 first, then OSM border_type /
 * designation tags. Lookup failures only warn: naming never fails a fetch.
 */
export async function deriveLayerName(
	features: BoundaryFeature[],
	country: string,
	tagTally: TagTally,
	opts: { fetch?: FetchLike; signal?: AbortSignal; warn?: (message: string) => void } = {}
): Promise<LayerName | null> {
	try {
		const name = await fromWikidata(features, country, opts);
		if (name) return name;
	} catch (e) {
		(opts.warn ?? console.warn)(
			`⚠ Could not look up the layer name on Wikidata (${e instanceof Error ? e.message : e}); trying OSM tags.`
		);
	}
	const tag = majority(new Map(Object.entries(tagTally)), features.length);
	if (!tag) return null;
	return { ...toLayerLabel(tag, country), source: 'osm-tags', class: { label: tag } };
}
