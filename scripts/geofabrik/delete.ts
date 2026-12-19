/**
 * `--delete FI-10`: moves layers to their backup (deleted/…), where the app no longer sees them but a
 * rebuild can restore them. `--delete --hard`: deletes them and any backup for good. Either way the
 * country's boundary basis (source.osm.pbf) stays, so a rebuild needs no full download.
 */
import { createInterface } from 'node:readline/promises';
import { DEFAULT_LAYERS, layerId } from '../../src/lib/config';
import { basisPath, writeManifest, type LayerStatus } from '../../src/lib/server/boundary-store';
import { hardDelete, readBackup, softDelete } from './backups';
import { fail, failed, flags, ids, openStore, progress, step } from './context';
import { parseTargets } from './targets';

const day = (iso?: string) => iso?.slice(0, 10) ?? 'an unknown date';

function describeLayer(status: LayerStatus) {
	const parts = [
		status.features !== undefined && `${status.features} boundaries`,
		status.version,
		status.source && `from ${status.source === 'geofabrik' ? 'Geofabrik' : 'Overpass'}`
	];
	return parts.filter(Boolean).join(', ');
}

async function confirm(question: string) {
	if (flags.has('--yes')) return true;
	if (!process.stdin.isTTY)
		fail('Not deleting: no terminal to ask in. Add --yes to delete without the question.');
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
	} finally {
		rl.close();
	}
}

export async function runDelete() {
	if (!ids.length) fail('--delete needs the layers to delete, e.g. --delete FI-10');
	const hard = flags.has('--hard');
	const store = openStore();
	const work: {
		id: string;
		live: LayerStatus | null;
		backup: LayerStatus | null;
		basis: string;
	}[] = [];
	const lines: string[] = [];
	for (const [country, levels] of await parseTargets()) {
		for (const level of levels) {
			const id = layerId(country, level);
			const [live, backup] = await step(
				'Blob store',
				Promise.all([store.getStatus(id), readBackup(store, id)])
			).catch((e) => fail(`${id}: ${e instanceof Error ? e.message : e}`));
			const backupNote = backup ? ` (backup from ${day(backup.deletedAt)})` : '';
			if (!live && !(hard && backup)) {
				progress.log(
					backup
						? `${id}: already deleted${backupNote}; --delete --hard removes the backup`
						: `${id}: not in the store`
				);
				continue;
			}
			work.push({ id, live, backup, basis: basisPath(country) });
			if (!hard)
				lines.push(
					`  ${id}: ${describeLayer(live!)} → deleted/ (restorable)${backup ? `, replacing the backup from ${day(backup.deletedAt)}` : ''}`
				);
			else
				lines.push(
					`  ${id}: ${[live && `the layer (${describeLayer(live)})`, backup && `the backup from ${day(backup.deletedAt)}`].filter(Boolean).join(' and ')}, for good`
				);
		}
	}
	if (!work.length) {
		process.exitCode = 1;
		return;
	}

	progress.log(hard ? 'Deleting for good:' : 'Moving to the backup (deleted/…):');
	for (const line of lines) progress.log(line);
	const bases = [...new Set(work.map((w) => w.basis))];
	progress.log(`Kept: ${bases.join(', ')} (rebuilding needs no full download)`);
	const defaults = work.filter(
		(w) => w.live && DEFAULT_LAYERS.some((t) => layerId(t.country, t.level) === w.id)
	);
	if (defaults.length)
		progress.log(
			`Note: ${defaults.map((w) => w.id).join(', ')} ${defaults.length === 1 ? 'is a default layer' : 'are default layers'} (config.ts DEFAULT_LAYERS): the site builds missing defaults again from Overpass.`
		);
	if (!(await confirm('Delete these from the boundary store?'))) {
		progress.log('Nothing deleted.');
		return;
	}

	let done = 0;
	for (const { id, live, backup } of work) {
		try {
			if (hard) await step('Blob store', hardDelete(store, id, live, backup));
			else await step('Blob store', softDelete(store, id, live!, backup));
			progress.log(`${id}: ${hard ? 'deleted' : 'moved to the backup'}`);
			done++;
		} catch (e) {
			failed(id, e);
		}
	}
	if (!done) return;
	// The list of layers the app shows (boundaries/layers.json).
	try {
		const layers = await step('Blob store', store.listLayers());
		await step('Blob store', writeManifest(store, layers));
		progress.log(`Layer list for the app: ${layers.join(', ') || '(empty)'}`);
	} catch (e) {
		failed('Layer list', e);
	}
}
