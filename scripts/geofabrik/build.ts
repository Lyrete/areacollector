/** Building a country's layers from an extract (or the patched basis) and storing them. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { layerId } from '../../src/lib/config';
import { boundaryPath, buildBoundaries, type RawBoundary } from '../../src/lib/server/boundaries';
import { storeLayer } from '../../src/lib/server/boundary-refresh';
import { basisPath } from '../../src/lib/server/boundary-store';
import { deriveLayerName } from '../../src/lib/server/layer-names';
import { formatBytes } from '../lib/progress';
import { flags, input, progress, step, openStore } from './context';
import { extractBoundaries, inCountry } from './extract';
import { sequenceOf } from './osmium';
import { extractFile } from './regions';
import { assembleRegions } from './split';
import type { Plan } from './updates';
import { removeBackup } from './backups';

export async function build({ country, levels, source, previous, backups }: Plan) {
	const store = openStore();
	const pbf =
		source.kind === 'patch'
			? source.pbf
			: source.kind === 'regions'
				? await assembleRegions(country, source.items, source.sequence, source.timestamp)
				: (input ?? extractFile(source.region));
	const sourceSequence = source.kind === 'extract' ? await sequenceOf(pbf) : source.sequence;
	const extracted = await extractBoundaries(country, pbf, levels, sourceSequence);
	const features = inCountry(country, extracted.features);
	const raw: RawBoundary[] = features.map((f) => ({
		relationId: f.properties['@id'],
		tags: f.properties,
		geometry: f.geometry
	}));

	for (const level of levels) {
		const id = layerId(country, level);
		progress.phase(`Simplifying ${id}`);
		const { collection, tagTally } = buildBoundaries(raw, country, level);
		progress.end(`${collection.features.length} boundaries`);
		// osmium skips relations whose polygons it can't build: cut off at the extract's edge
		// (normally a neighbour's), or broken in OSM (the Overpass path would keep them as they are).
		const built = new Set(extracted.features.map((f) => String(f.properties['@id'])));
		const unbuilt = extracted.relations.filter(
			(r) => r.tags.admin_level === String(level) && !built.has(r.id)
		);
		const cutOff = unbuilt.filter((r) => r.cutOff);
		const broken = unbuilt.filter((r) => !r.cutOff);
		const named = (rs: typeof unbuilt, max: number, ids: boolean) =>
			rs
				.slice(0, max)
				.map((r) => `${r.tags.name ?? '?'}${ids ? ` (r${r.id})` : ''}`)
				.join(', ') + (rs.length > max ? ', …' : '');
		if (cutOff.length)
			progress.log(
				`${id}: ${cutOff.length} relation(s) cut off at the extract's edge (normally a neighbour's; its own country's extract has it complete): ${named(cutOff, 5, false)}`
			);
		// These are worth fixing on openstreetmap.org: all of them, with ids.
		if (broken.length)
			progress.log(
				`${id}: ${broken.length} relation(s) couldn't be assembled although complete (invalid geometry in OSM): ${named(broken, Infinity, true)}`
			);
		if (collection.features.length === 0) {
			progress.log(`${id}: no admin_level=${level} boundaries in the extract; not stored`);
			process.exitCode = 1;
			continue;
		}
		// A display name for layers config.ts doesn't name (Wikidata, then OSM tags; never fails).
		progress.phase(`Naming ${id}`);
		const derived = await deriveLayerName(collection.features, country, tagTally, {
			warn: (message) => progress.log(`${id}: ${message}`)
		});
		progress.end(derived?.label ?? 'no name found');
		const { unchanged, bytes, status } = await storeLayer(store, id, collection, {
			previous: previous.get(level) ?? null,
			source: 'geofabrik',
			sourceMd5: source.kind === 'extract' ? source.md5 : undefined,
			sourceSequence,
			name: derived ? { label: derived.label, unit: derived.unit } : undefined
		});
		progress.log(
			`${id}: ${unchanged ? 'unchanged' : 'stored'} · ${collection.features.length} boundaries · ${formatBytes(bytes)} · ${status.version}`
		);
		// A soft-deleted level is live again: its backup is out of date.
		const backup = backups.get(level);
		if (backup) {
			await step('Blob store', removeBackup(store, id, backup));
			progress.log(`${id}: removed the backup from ${backup.deletedAt?.slice(0, 10)}`);
		}
		if (flags.has('--local')) {
			const file = boundaryPath(country, level);
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file + '.tmp', JSON.stringify(collection));
			await rename(file + '.tmp', file);
			progress.log(`${id}: wrote ${file}`);
		}
	}
	// The basis of the next update check: this build's boundary objects.
	await step('Blob store', store.putFile(basisPath(country), await readFile(extracted.filtered)));
}
