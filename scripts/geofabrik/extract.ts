/** Assembling a country's boundary relations into polygons, and keeping those inside the country. */
import { createReadStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { booleanPointInPolygon, pointOnFeature } from '@turf/turf';
import type { Feature, MultiPolygon, Polygon } from 'geojson';
import { CACHE_DIR, progress } from './context';
import {
	atLevels,
	missingRefs,
	oplTags,
	osmiumLines,
	REGION_LEVELS,
	run,
	SEQUENCE_HEADER
} from './osmium';

export type ExportedFeature = Feature<Polygon | MultiPolygon, Record<string, string>>;

/** Boundary relations of the extract, assembled into polygons by osmium. */
export async function extractBoundaries(
	country: string,
	pbf: string,
	levels: number[],
	sequence?: number
) {
	const filtered = resolve(CACHE_DIR, `${country}-boundaries.osm.pbf`);
	const leveled = resolve(CACHE_DIR, `${country}-levels.osm.pbf`);
	const exported = resolve(CACHE_DIR, `${country}-boundaries.geojsonseq`);
	await mkdir(CACHE_DIR, { recursive: true });
	progress.phase(`Filtering boundary relations (${country})`);
	// Every admin level, kept as the basis of the next update (with its relations' ways and nodes).
	await run('osmium', [
		'tags-filter',
		pbf,
		'r/boundary=administrative',
		'-o',
		filtered,
		'--overwrite',
		// The basis of the next update: which diffs to apply to it.
		...(sequence === undefined ? [] : [`--output-header=${SEQUENCE_HEADER}=${sequence}`])
	]);
	// Only the levels this build needs (plus the border, and the regions as its fallback): a big
	// country's every level in full detail is gigabytes of GeoJSON.
	await atLevels(filtered, leveled, [...levels, ...REGION_LEVELS]);
	progress.end();
	progress.phase(`Assembling polygons (${country})`);
	await run('osmium', [
		'export',
		leveled,
		'-f',
		'geojsonseq',
		'--geometry-types=polygon',
		'-a',
		'type,id',
		'-o',
		exported,
		'--overwrite'
	]);
	// Line by line: one string of it all can exceed what V8 allows (France: "Invalid string length").
	const features: ExportedFeature[] = [];
	for await (const raw of createInterface({
		input: createReadStream(exported),
		crlfDelay: Infinity
	})) {
		// geojsonseq records start with an ASCII record separator.
		const line = (raw.startsWith('\u001e') ? raw.slice(1) : raw).trim();
		if (!line) continue;
		const f = JSON.parse(line) as ExportedFeature;
		if (f.properties['@type'] === 'relation') features.push(f);
	}
	// Relations cut off at the extract's edge (usually a neighbour's, with only some of its ways in
	// the extract): a member way is missing, or misses nodes. check-refs names each missing object
	// once (with the first relation using it), so match the relations' members against them.
	const incomplete = new Set(
		(await missingRefs(leveled)).flatMap(({ missing, by }) =>
			missing[0] === 'w' ? [missing] : by[0] === 'w' ? [by] : []
		)
	);
	// Every boundary relation at these levels, assembled or not (OPL: one object per line).
	const relations: { id: string; tags: Record<string, string>; cutOff: boolean }[] = [];
	await osmiumLines(['cat', leveled, '-t', 'relation', '-f', 'opl'], (line) => {
		if (!line.startsWith('r')) return;
		const id = line.slice(1, line.indexOf(' '));
		const ways = / M(\S*)/.exec(line)?.[1].match(/w\d+(?=@)/g) ?? [];
		relations.push({ id, tags: oplTags(line), cutOff: ways.some((w) => incomplete.has(w)) });
	});
	progress.end(`${features.length} of ${relations.length} boundary relations assembled`);
	return { features, relations, filtered };
}

/** Keeps the boundaries inside the country (like Overpass `area["ISO3166-1"=CC]`). */
export function inCountry(country: string, features: ExportedFeature[]) {
	const border = features.find(
		(f) => f.properties.admin_level === '2' && f.properties['ISO3166-1'] === country
	);
	// The border relation often can't be assembled when the extract leaves part of the country out
	// (Spain without the Canaries): then the country's regions (ISO3166-2=ES-…) stand in for it.
	const regions = border
		? []
		: features.filter(
				(f) =>
					REGION_LEVELS.includes(Number(f.properties.admin_level)) &&
					f.properties['ISO3166-2']?.startsWith(`${country}-`)
			);
	const areas = border ? [border] : regions;
	if (!areas.length) {
		progress.log(
			`${country}: neither the country's border (admin_level=2, ISO3166-1=${country}) nor its regions (admin_level 3–4, ISO3166-2=${country}-…) are in the extract; keeping every boundary`
		);
		return features;
	}
	if (!border)
		progress.log(
			`${country}: the country's border isn't in the extract (cut off); using its ${regions.length} regions (ISO3166-2=${country}-…) instead`
		);
	return features.filter((f) => {
		const point = pointOnFeature(f);
		return areas.some((a) => booleanPointInPolygon(point, a));
	});
}
