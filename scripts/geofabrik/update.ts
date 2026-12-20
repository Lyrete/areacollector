/** The update run: decide per country, download what's needed, build, and list the layers. */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { layerId } from '../../src/lib/config';
import { writeManifest } from '../../src/lib/server/boundary-store';
import { describe, failed, flags, input, output, progress, step, openStore } from './context';
import { restoreBackup } from './backups';
import { build } from './build';
import { downloadAll, extractFile, isCached } from './regions';
import { parseTargets } from './targets';
import { type Decision, decide, type Plan } from './updates';
import { filterRegion, regionReady } from './split';
import { dropDecision } from './decisions';

export async function runUpdate() {
	// 1. Which countries need a rebuild. A failed check counts as one (the rebuild reports the problem).
	const decisions: Decision[] = [];
	for (const [country, levels] of await parseTargets()) {
		try {
			decisions.push(await decide(country, levels));
		} catch (e) {
			failed(country, e);
			decisions.push({ country, levels, rebuild: true, reason: `check failed: ${describe(e)}` });
		}
	}
	const restoring = (d: Decision) => (d.restore ?? []).map((r) => layerId(d.country, r.level));
	if (output) {
		const result = {
			// To build: rebuilds, and soft-deleted layers to restore (a run with them restores them).
			layers: decisions.flatMap((d) =>
				d.rebuild ? d.levels.map((l) => layerId(d.country, l)) : restoring(d)
			),
			countries: Object.fromEntries(
				decisions.map((d) => [
					d.country,
					{
						rebuild: d.rebuild,
						...(restoring(d).length ? { restore: restoring(d) } : {}),
						reason: d.reason
					}
				])
			)
		};
		await mkdir(dirname(output), { recursive: true });
		await writeFile(output, JSON.stringify(result, null, 2) + '\n');
		// The same as a Markdown table next to it (for the GitHub Actions job summary).
		const cell = (text: string) => text.replace(/\|/g, '/').replace(/\s*\n\s*/g, ' ');
		const table = [
			'| Country | Layers | Rebuild | Why |',
			'|---|---|---|---|',
			...decisions.map(
				(d) =>
					`| ${d.country} | ${d.levels.map((l) => layerId(d.country, l)).join(', ')} | ${d.rebuild ? ':white_check_mark:' : restoring(d).length ? `no; restore ${restoring(d).join(', ')} from the backup` : ':x:'} | ${cell(d.reason)} |`
			)
		];
		await writeFile(output.replace(/(\.json)?$/, '.md'), table.join('\n') + '\n');
	}
	if (flags.has('--check')) {
		// The check's own failures become rebuilds for the next step, which reports them if they persist.
		process.exitCode = 0;
		process.exit();
	}
	const plans = decisions.flatMap((d) => (d.plan ? [d.plan] : []));

	// 2. Download them (a few at a time), unless cached or given with --input.
	// Countries sharing an extract (IL and PS: israel-and-palestine) download it once.
	// Patched countries need nothing more.
	// Split countries download their regions, each cut down to its boundaries once it's in.
	const toDownload = new Map<string, { region: string; md5: string }>();
	const regionFiles = new Set<string>();
	for (const { country, source } of input ? [] : plans) {
		if (source.kind === 'regions') {
			let cached = 0;
			for (const item of source.items) {
				regionFiles.add(item.region);
				if (await regionReady(item)) cached++;
				else toDownload.set(item.region, item);
			}
			if (cached)
				progress.log(`${country}: ${cached} of ${source.items.length} regions already cached`);
			continue;
		}
		if (source.kind !== 'extract' || toDownload.has(source.region)) continue;
		if (await isCached(source.region, source.md5))
			progress.log(`${country}: using the cached extract (${extractFile(source.region)})`);
		else toDownload.set(source.region, source);
	}
	const downloadErrors = await downloadAll([...toDownload.values()], async (item) => {
		if (regionFiles.has(item.region)) await filterRegion(item);
	});
	if (downloadErrors.size) process.exitCode = 1;
	const failedDownload = (source: Plan['source']) =>
		source.kind === 'extract'
			? downloadErrors.has(source.region)
			: source.kind === 'regions' && source.items.some((i) => downloadErrors.has(i.region));

	// 3. Build and store each country's layers, and put back soft-deleted layers that are current.
	let built = 0;
	for (const d of decisions) {
		for (const { level, backup, checkedSequence } of d.restore ?? []) {
			const id = layerId(d.country, level);
			try {
				await step(
					'Blob store',
					restoreBackup(openStore(), id, backup, checkedSequence ? { checkedSequence } : {})
				);
				progress.log(
					`${id}: restored from the backup of ${backup.deletedAt?.slice(0, 10)} · ${backup.features} boundaries · ${backup.version}`
				);
				built++;
			} catch (e) {
				failed(id, e);
			}
		}
	}
	for (const plan of plans) {
		if (failedDownload(plan.source)) continue;
		try {
			await build(plan);
			await dropDecision(plan.country);
			built++;
		} catch (e) {
			failed(plan.country, e);
		}
	}

	// 4. The list of layers the app shows (boundaries/layers.json), when something was (re)built or restored.
	if (built) {
		try {
			const store = openStore();
			const layers = await step('Blob store', store.listLayers());
			await step('Blob store', writeManifest(store, layers));
			progress.log(`Layer list for the app: ${layers.join(', ')}`);
		} catch (e) {
			failed('Layer list', e);
		}
	}
}
