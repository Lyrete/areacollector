/**
 * Countries Geofabrik splits into sub-regions (Germany's states, France's regions…): their full
 * downloads go region by region, each region cut down to its boundary objects as soon as it arrives,
 * and the pieces merged into the country's. When a change uses objects the stored boundaries lack,
 * only the regions around it are downloaded (repairFromRegions).
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { booleanIntersects, bboxPolygon, polygon } from '@turf/turf';
import type { BBox, Position } from 'geojson';
import { CACHE_DIR, flags, progress, step } from './context';
import { fetchText } from './http';
import { getid, osmiumLines, run, SEQUENCE_HEADER, timestampOf } from './osmium';
import {
	downloadAll,
	type Extract,
	extractFile,
	extractName,
	isCached,
	type SubRegion
} from './regions';

export type RegionItem = { region: string; md5: string };

/** The md5 Geofabrik publishes next to an extract. */
export const publishedMd5 = async (pbf: string) =>
	(await step('Geofabrik', fetchText(`${pbf}.md5`))).trim().split(/\s+/)[0];

/** Every sub-region of the extract, with its md5 (for downloading). */
export async function regionItems(regions: SubRegion[]): Promise<RegionItem[]> {
	return Promise.all(regions.map(async (r) => ({ region: r.pbf, md5: await publishedMd5(r.pbf) })));
}

const PIECES_DIR = resolve(CACHE_DIR, 'regions');
/** A region's boundary objects, named by the md5 of the extract they were cut from. */
const piecePath = (item: RegionItem) =>
	resolve(PIECES_DIR, `${extractName(item.region)}-${item.md5.slice(0, 12)}.osm.pbf`);

/** Whether the region needs no download: its boundary objects or the extract itself are cached. */
export const regionReady = async (item: RegionItem) =>
	existsSync(piecePath(item)) || (await isCached(item.region, item.md5));

/**
 * Cuts a downloaded region down to its boundary objects (kept in the cache; the header keeps the
 * extract's timestamp). With --prune-cache the region's extract is deleted afterwards.
 */
export async function filterRegion(item: RegionItem) {
	const piece = piecePath(item);
	if (!existsSync(piece)) {
		await mkdir(PIECES_DIR, { recursive: true });
		await run('osmium', [
			'tags-filter',
			extractFile(item.region),
			'r/boundary=administrative',
			'-o',
			piece + '.tmp.osm.pbf',
			'--overwrite'
		]);
		await rename(piece + '.tmp.osm.pbf', piece);
		// Pieces of older versions of the region.
		const name = extractName(item.region);
		for (const f of await readdir(PIECES_DIR))
			if (f.startsWith(`${name}-`) && /^[0-9a-f]{12}\.osm\.pbf$/.test(f.slice(name.length + 1)))
				if (resolve(PIECES_DIR, f) !== piece) await rm(resolve(PIECES_DIR, f), { force: true });
	}
	if (flags.has('--prune-cache')) await pruneExtract(item.region);
	return piece;
}

async function pruneExtract(region: string) {
	await rm(extractFile(region), { force: true });
	await rm(extractFile(region) + '.md5', { force: true });
}

/**
 * The country's boundary objects, merged from its regions' (objects in several regions, such as
 * relations and ways at their borders, are written once). The regions must come from the same
 * daily update as the country's diffs (`timestamp`), which gives the merged file its `sequence`.
 */
export async function assembleRegions(
	country: string,
	items: RegionItem[],
	sequence?: number,
	timestamp?: string
) {
	progress.phase(`Merging ${items.length} regions (${country})`);
	const pieces: string[] = [];
	for (const item of items) {
		const piece = await filterRegion(item);
		const stamp = await timestampOf(piece);
		if (timestamp && stamp !== timestamp)
			throw new Error(
				`Geofabrik is midway through today's update (${extractName(item.region)} is from ${stamp ?? 'an unknown time'}, the country's diffs from ${timestamp}); run again later`
			);
		pieces.push(piece);
	}
	const merged = resolve(CACHE_DIR, `${country}-regions.osm.pbf`);
	await run('osmium', [
		'merge',
		...pieces,
		'-o',
		merged,
		'--overwrite',
		...(sequence === undefined ? [] : [`--output-header=${SEQUENCE_HEADER}=${sequence}`])
	]);
	progress.end();
	return merged;
}

/** Outer rings of an Osmosis .poly file (holes ignored: only used to find overlaps). */
function parsePoly(text: string): Position[][] {
	const lines = text.split('\n').map((l) => l.trim());
	const rings: Position[][] = [];
	let i = 1; // the first line names the file
	while (i < lines.length && lines[i] !== 'END') {
		const hole = lines[i].startsWith('!');
		const ring: Position[] = [];
		for (i++; i < lines.length && lines[i] !== 'END'; i++) {
			const [x, y] = lines[i].split(/\s+/).map(Number);
			if (Number.isFinite(x) && Number.isFinite(y)) ring.push([x, y]);
		}
		i++; // the ring's END
		if (!hole && ring.length >= 3) {
			const [first, last] = [ring[0], ring[ring.length - 1]];
			if (first[0] !== last[0] || first[1] !== last[1]) ring.push(first);
			if (ring.length >= 4) rings.push(ring);
		}
	}
	return rings;
}

/** A sub-region's outline (cached; Geofabrik's .poly files change rarely). */
async function outline(region: SubRegion) {
	if (!region.poly) return null;
	const file = resolve(CACHE_DIR, 'poly', `${region.id}.poly`);
	let text = await readFile(file, 'utf8').catch(() => null);
	if (text === null) {
		text = await step('Geofabrik', fetchText(region.poly));
		await mkdir(resolve(CACHE_DIR, 'poly'), { recursive: true });
		await writeFile(file, text);
	}
	return parsePoly(text);
}

/** How far around the changed boundaries to look for regions (degrees). */
const MARGIN = 0.05;
/** More objects to locate than this: one box around all of them. */
const MAX_LOOKUPS = 20;

/** Bounding boxes of these objects (their nodes in `pbf`, with ways' and relations' members). */
async function boxes(pbf: string, ids: string[]): Promise<BBox[]> {
	const groups = ids.length > MAX_LOOKUPS ? [ids] : ids.map((id) => [id]);
	const result: BBox[] = [];
	for (const group of groups) {
		const box: BBox = [Infinity, Infinity, -Infinity, -Infinity];
		await osmiumLines(
			['getid', '-r', pbf, ...group, '-f', 'opl'],
			(line) => {
				if (line[0] !== 'n') return;
				const x = Number(/ x(-?[\d.]+)/.exec(line)?.[1]);
				const y = Number(/ y(-?[\d.]+)/.exec(line)?.[1]);
				if (!Number.isFinite(x) || !Number.isFinite(y)) return;
				box[0] = Math.min(box[0], x);
				box[1] = Math.min(box[1], y);
				box[2] = Math.max(box[2], x);
				box[3] = Math.max(box[3], y);
			},
			[0, 1]
		);
		if (Number.isFinite(box[0]))
			result.push([box[0] - MARGIN, box[1] - MARGIN, box[2] + MARGIN, box[3] + MARGIN]);
	}
	return result;
}

/**
 * The sub-regions around the objects that use the missing ones (`by`: relations missing a way,
 * ways missing a node), from their nodes in `pbf`. Empty if they can't be placed.
 */
export async function locateRegions(extract: Extract, pbf: string, by: string[]) {
	const found = await boxes(pbf, [...new Set(by)]);
	if (!found.length) return [];
	const hits: SubRegion[] = [];
	for (const region of extract.regions) {
		const rings = await outline(region);
		if (!rings) return extract.regions; // no outline to go by: every region
		const touches = rings.some((ring) =>
			found.some((b) => booleanIntersects(bboxPolygon(b), polygon([ring])))
		);
		if (touches) hits.push(region);
	}
	return hits;
}

/**
 * Adds the missing objects (`ids`, with their nodes) from these regions' extracts to the patched
 * boundaries, as `out`. Only objects the patched file lacks are added, so nothing gets two versions.
 * Returns how many objects were added.
 */
export async function repairFromRegions(
	country: string,
	regions: SubRegion[],
	patched: string,
	ids: string[],
	out: string,
	sequence: number
) {
	const items = await regionItems(regions);
	const missing: RegionItem[] = [];
	for (const item of items) if (!(await isCached(item.region, item.md5))) missing.push(item);
	const errors = await downloadAll(missing);
	if (errors.size)
		throw new Error(`couldn't download ${[...errors.keys()].map(extractName).join(', ')}`);

	const work = resolve(CACHE_DIR, 'patch', country);
	await mkdir(work, { recursive: true });
	progress.phase(`Checking ${country}: taking the missing objects from ${items.length} region(s)`);
	const idFile = resolve(work, 'missing-ids.txt');
	await writeFile(idFile, ids.join('\n') + '\n');
	const pieces: string[] = [];
	for (const [i, item] of items.entries()) {
		const piece = resolve(work, `region-${i}.osm.pbf`);
		await getid(['-r', extractFile(item.region), '-i', idFile, '-o', piece, '--overwrite']);
		pieces.push(piece);
	}
	const found = resolve(work, 'found.osm.pbf');
	await run('osmium', ['merge', ...pieces, '-o', found, '--overwrite']);
	// Leave out what the patched file has already (nodes shared with boundaries it holds).
	const foundIds: string[] = [];
	await osmiumLines(['cat', found, '-f', 'opl'], (line) => {
		if (line) foundIds.push(line.slice(0, line.indexOf(' ')));
	});
	// Nothing found: the caller's recheck reports the gap. (osmium refuses empty id lists.)
	if (!foundIds.length) {
		await run('osmium', ['cat', patched, '-o', out, '--overwrite']);
		if (flags.has('--prune-cache')) for (const item of items) await pruneExtract(item.region);
		return 0;
	}
	const foundFile = resolve(work, 'found-ids.txt');
	await writeFile(foundFile, foundIds.join('\n') + '\n');
	const present = resolve(work, 'present.opl');
	await getid([patched, '-i', foundFile, '-f', 'opl', '-o', present, '--overwrite']);
	const presentIds = (await readFile(present, 'utf8'))
		.split('\n')
		.filter(Boolean)
		.map((l) => l.slice(0, l.indexOf(' ')));
	let fresh = found;
	if (presentIds.length) {
		const presentFile = resolve(work, 'present-ids.txt');
		await writeFile(presentFile, presentIds.join('\n') + '\n');
		fresh = resolve(work, 'fresh.osm.pbf');
		await run('osmium', ['removeid', found, '-i', presentFile, '-o', fresh, '--overwrite']);
	}
	await run('osmium', [
		'merge',
		patched,
		fresh,
		'-o',
		out,
		'--overwrite',
		`--output-header=${SEQUENCE_HEADER}=${sequence}`
	]);
	if (flags.has('--prune-cache')) for (const item of items) await pruneExtract(item.region);
	return foundIds.length - presentIds.length;
}
