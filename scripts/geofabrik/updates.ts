/** Whether a country's layers need a rebuild (Geofabrik's daily diffs), and patching the stored basis. */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { layerId } from '../../src/lib/config';
import {
	basisPath,
	PROCESSING_VERSION,
	type LayerStatus
} from '../../src/lib/server/boundary-store';
import { CACHE_DIR, describe, flags, input, MAX_DIFFS, progress, step, openStore } from './context';
import { fetchText, geofabrik } from './http';
import { type Extract, extractFor, md5Of, readState } from './regions';
import { locateRegions, regionItems, type RegionItem, repairFromRegions } from './split';
import { saveDecision, savedDecision } from './decisions';
import { readBackup, unusable } from './backups';
import {
	atLevels,
	BORDER_LEVEL,
	missingGeometry,
	missingRefs,
	oplTags,
	run,
	SEQUENCE_HEADER,
	sequenceOf
} from './osmium';

export type Plan = {
	country: string;
	levels: number[];
	source:
		| /** The extract (region '' with --input), downloaded unless cached. */
		  {
				kind: 'extract';
				region: string;
				md5: string;
		  } /** The stored boundaries with the daily diffs applied. */
		| { kind: 'patch'; pbf: string; sequence: number }
		/** The country's sub-regions (see split.ts), as of the diffs' `sequence` and `timestamp`. */
		| { kind: 'regions'; items: RegionItem[]; sequence?: number; timestamp?: string };
	previous: Map<number, LayerStatus | null>;
	/** Backups of soft-deleted levels, removed once the level is stored again. */
	backups: Map<number, LayerStatus>;
};

/** A soft-deleted level whose backup is still current: put back as the live layer. */
export type Restore = { level: number; backup: LayerStatus; checkedSequence?: number };

export type Decision = {
	country: string;
	levels: number[];
	rebuild: boolean;
	reason: string;
	/** What to build (missing if the check itself failed). */
	plan?: Plan;
	/** Soft-deleted levels to restore instead (when nothing needs a rebuild). */
	restore?: Restore[];
	/** A check's patch that still needs objects from these regions (the build adds them). */
	pending?: PendingRepair;
};

/** What a build needs to finish a check's patch with objects from the regions (see resumeRepair). */
export type PendingRepair = {
	patched: string;
	gaps: string[];
	/** Gaps the stored boundaries had already (boundaries cut off at the edge): not ours to fill. */
	before: string[];
	regions: string[];
	from: number;
	current: number;
	/** The reason, up to the patch. */
	why: string;
};

/** Path of daily diff `seq` under the updates URL: 5005 → 000/005/005.osc.gz. */
export const diffPath = (seq: number) =>
	String(seq)
		.padStart(9, '0')
		.replace(/^(\d{3})(\d{3})(\d{3})$/, '$1/$2/$3') + '.osc.gz';

/** Downloads the daily diffs after `from` up to `to` (cached); null if one is gone from the server. */
export async function downloadDiffs(extract: Extract, from: number, to: number) {
	const dir = resolve(CACHE_DIR, 'updates', extract.id);
	await mkdir(dir, { recursive: true });
	const files: string[] = [];
	for (let seq = from + 1; seq <= to; seq++) {
		const file = resolve(dir, `${seq}.osc.gz`);
		if (!existsSync(file)) {
			const url = `${extract.updates}/${diffPath(seq)}`;
			const body = await geofabrik(
				url,
				async (res) => (res.status === 404 ? null : new Uint8Array(await res.arrayBuffer())),
				{ allow404: true }
			);
			if (!body) return null;
			await writeFile(file + '.part', body);
			await rename(file + '.part', file);
		}
		files.push(file);
	}
	return files;
}

/** "diff 101" or "diffs 101–105": the diffs after `from` up to `to`. */
export const diffRange = (from: number, to: number) =>
	to === from + 1 ? `diff ${to}` : `diffs ${from + 1}–${to}`;

/**
 * The stored boundaries with the daily diffs after them applied, if that gives every boundary at
 * our levels all its ways and nodes. A change can start using objects the basis doesn't hold (a
 * border moved onto an existing road, an existing way added to a relation), which only the full
 * extract has: then the reason to download it instead.
 */
export async function patchBasis(
	country: string,
	extract: Extract,
	basis: string,
	levels: number[],
	current: number
): Promise<
	| { pbf: string; from: number; added?: { regions: string[]; objects: number } }
	| { from: number; needsRegions: string[]; patched: string; gaps: string[]; before: string[] }
	| { fallback: string }
> {
	const from = await sequenceOf(basis);
	if (from === undefined) return { fallback: 'the stored boundaries have no sequence number' };
	if (current - from > MAX_DIFFS)
		return { fallback: `the stored boundaries are ${current - from} days old` };
	const diffs = await step('Geofabrik', downloadDiffs(extract, from, current));
	if (!diffs) return { fallback: `a diff after ${from} is no longer on Geofabrik` };
	const work = resolve(CACHE_DIR, 'patch', country);
	await mkdir(work, { recursive: true });
	const applied = resolve(work, 'applied.osm.pbf');
	await run('osmium', ['apply-changes', basis, ...diffs, '-o', applied, '--overwrite']);
	// Back to boundary objects only (the diffs bring every other changed object along).
	const patched = resolve(work, 'patched.osm.pbf');
	await run('osmium', [
		'tags-filter',
		applied,
		'r/boundary=administrative',
		'-o',
		patched,
		'--overwrite',
		`--output-header=${SEQUENCE_HEADER}=${current}`
	]);
	// Boundaries cut off at the extract's edge miss members already; only new gaps count.
	const before = await missingGeometry(
		await atLevels(basis, resolve(work, 'before.osm.pbf'), levels)
	);
	const after = await missingGeometry(
		await atLevels(patched, resolve(work, 'after.osm.pbf'), levels)
	);
	const gaps = [...after].filter((id) => !before.has(id));
	if (!gaps.length) return { pbf: patched, from };
	const ways = gaps.filter((id) => id[0] === 'w').length;
	const nodes = gaps.length - ways;
	const n = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;
	const lacking = `the changes use ${[ways && n(ways, 'way'), nodes && n(nodes, 'node')].filter(Boolean).join(' and ')} the stored boundaries don't hold`;
	if (!extract.regions.length) return { fallback: lacking };

	// A split country: take the missing objects from the regions around the boundaries using them.
	const afterLevels = resolve(work, 'after.osm.pbf');
	const by = (await missingRefs(afterLevels)).filter((r) => gaps.includes(r.missing));
	const regions = await locateRegions(
		extract,
		afterLevels,
		by.map((r) => r.by)
	);
	if (!regions.length) return { fallback: `${lacking}, and they couldn't be placed in a region` };
	const names = regions.map((r) => r.id);
	// A check only says which; the build's own check downloads them.
	if (flags.has('--check'))
		return { from, needsRegions: names, patched, gaps, before: [...before] };
	const repaired = resolve(work, 'repaired.osm.pbf');
	try {
		const objects = await repairFromRegions(country, regions, patched, gaps, repaired, current);
		const left = await missingGeometry(
			await atLevels(repaired, resolve(work, 'repaired-levels.osm.pbf'), levels)
		);
		if (![...left].some((id) => !before.has(id)))
			return { pbf: repaired, from, added: { regions: names, objects } };
		return { fallback: `${lacking}, and not all of them are in ${names.join(', ')}` };
	} catch (e) {
		return {
			fallback: `${lacking}, and taking them from ${names.join(', ')} failed: ${describe(e)}`
		};
	}
}

/** How a patch was made, for the decision's reason. */
const patchedWith = (
	patch: { from: number; added?: { regions: string[]; objects: number } },
	current: number
) =>
	`patching the stored boundaries with ${diffRange(patch.from, current)}` +
	(patch.added
		? `, plus ${patch.added.objects} object${patch.added.objects === 1 ? '' : 's'} from ${patch.added.regions.join(', ')}`
		: '');

/**
 * What the diffs change among our boundaries: relations tagged boundary=administrative at the
 * levels (or 2), and objects in the basis (those relations with their ways and nodes).
 */
export async function boundaryChanges(
	country: string,
	basis: string,
	diffs: string[],
	levels: number[]
) {
	const work = resolve(CACHE_DIR, 'check', country);
	await mkdir(work, { recursive: true });
	const wanted = new Set([...levels, BORDER_LEVEL].map(String));
	// All the days as one change set (latest version of each object).
	const merged = resolve(work, 'changes.osc.gz');
	await run('osmium', ['merge-changes', '-s', ...diffs, '-o', merged, '--overwrite']);
	const opl = resolve(work, 'changes.opl');
	await run('osmium', ['cat', merged, '-f', 'opl', '-o', opl, '--overwrite']);
	const ids: string[] = [];
	let tagged = 0;
	for (const line of (await readFile(opl, 'utf8')).split('\n')) {
		if (!line) continue;
		ids.push(line.slice(0, line.indexOf(' ')));
		if (line.startsWith('r')) {
			const tags = oplTags(line);
			if (tags.boundary === 'administrative' && wanted.has(tags.admin_level)) tagged++;
		}
	}
	// The basis at our levels, then which of the changed objects are in it.
	const levelBasis = await atLevels(basis, resolve(work, 'basis-levels.osm.pbf'), levels);
	const idFile = resolve(work, 'ids.txt');
	await writeFile(idFile, ids.join('\n') + '\n');
	const hits = resolve(work, 'hits.opl');
	// getid exits with 1 when some ids aren't found, which is the normal case here.
	await run('osmium', [
		'getid',
		levelBasis,
		'-i',
		idFile,
		'-f',
		'opl',
		'-o',
		hits,
		'--overwrite'
	]).catch((e: { code?: number }) => {
		if (e.code !== 1) throw e;
	});
	const counts = { relations: 0, ways: 0, nodes: 0 };
	for (const line of (await readFile(hits, 'utf8')).split('\n')) {
		if (line[0] === 'r') counts.relations++;
		else if (line[0] === 'w') counts.ways++;
		else if (line[0] === 'n') counts.nodes++;
	}
	return { changed: ids.length, tagged, ...counts };
}

/** A full download's source: the country's extract, or its sub-regions (see split.ts). */
async function fullSource(extract: Extract | null): Promise<Plan['source']> {
	if (extract?.regions.length)
		return {
			kind: 'regions',
			items: await regionItems(extract.regions),
			...(extract.updates ? await readState(extract) : {})
		};
	const md5 = input
		? await md5Of(input)
		: (await step('Geofabrik', fetchText(`${extract!.pbf}.md5`))).trim().split(/\s+/)[0];
	return { kind: 'extract', region: extract?.pbf ?? '', md5 };
}

/**
 * Whether the country's layers need a rebuild, and why. A decision a run made on the same state
 * (normally the workflow's --check, just before) is reused, with its patched boundaries.
 */
export async function decide(country: string, levels: number[]): Promise<Decision> {
	const store = openStore();
	progress.phase(`Checking ${country} for updates`);
	const extract = input ? null : await extractFor(country);
	const previous = new Map(
		await step(
			'Blob store',
			Promise.all(levels.map(async (l) => [l, await store.getStatus(layerId(country, l))] as const))
		)
	);
	const backups = new Map<number, LayerStatus>();
	for (const level of levels) {
		if (previous.get(level)) continue;
		const backup = await step('Blob store', readBackup(store, layerId(country, level)));
		if (backup) backups.set(level, backup);
	}
	if (flags.has('--force')) return decideFresh(country, levels, extract, previous, backups);

	const fingerprint = await fingerprintOf(levels, extract, previous, backups);
	const saved = await savedDecision(country, fingerprint);
	if (saved) {
		const at = `${saved.savedAt.slice(11, 16)} UTC`;
		if (saved.decision.pending) return resumeRepair(country, levels, extract!, saved.decision, at);
		progress.end(`rebuild (as decided at ${at}): ${saved.decision.reason}`);
		return saved.decision;
	}
	const decision = await decideFresh(country, levels, extract, previous, backups);
	if (decision.rebuild && (decision.plan || decision.pending))
		await saveDecision(country, fingerprint, decision);
	return decision;
}

/** What a decision depends on: a saved one is reused only while all of it is the same. */
async function fingerprintOf(
	levels: number[],
	extract: Extract | null,
	previous: Map<number, LayerStatus | null>,
	backups: Map<number, LayerStatus>
) {
	return JSON.stringify({
		levels: [...levels].sort((a, b) => a - b),
		flags: ['--full', '--reprocess'].filter((f) => flags.has(f)),
		input: input ? await md5Of(input) : null,
		layers: levels.map((l) => {
			const s = previous.get(l);
			return [
				l,
				s && [s.version, s.sourceSequence, s.checkedSequence, s.processing],
				backups.get(l)?.deletedAt ?? null
			];
		}),
		current: extract?.updates ? (await readState(extract)).sequence : null
	});
}

/** A saved check that still needs objects from regions: get them, then build from the patch. */
async function resumeRepair(
	country: string,
	levels: number[],
	extract: Extract,
	decision: Decision,
	at: string
): Promise<Decision> {
	const p = decision.pending!;
	// Another check: report it again (the build does the downloading).
	if (flags.has('--check')) {
		progress.end(`rebuild (as decided at ${at}): ${decision.reason}`);
		return decision;
	}
	const previous = decision.plan?.previous ?? new Map();
	const backups = decision.plan?.backups ?? new Map();
	progress.end(`using the decision made at ${at}: ${p.why}`);
	const regions = extract.regions.filter((r) => p.regions.includes(r.id));
	const work = resolve(CACHE_DIR, 'patch', country);
	await mkdir(work, { recursive: true });
	const repaired = resolve(work, 'repaired.osm.pbf');
	let fallback: string | undefined;
	try {
		const objects = await repairFromRegions(
			country,
			regions,
			p.patched,
			p.gaps,
			repaired,
			p.current
		);
		const left = await missingGeometry(
			await atLevels(repaired, resolve(work, 'repaired-levels.osm.pbf'), levels)
		);
		if (![...left].some((id) => !p.before.includes(id))) {
			const reason = `${p.why} (${patchedWith({ from: p.from, added: { regions: p.regions, objects } }, p.current)})`;
			progress.end(`rebuild: ${reason}`);
			const source = { kind: 'patch' as const, pbf: repaired, sequence: p.current };
			return {
				country,
				levels,
				rebuild: true,
				reason,
				plan: { country, levels, source, previous, backups }
			};
		}
		fallback = `not all the objects the changes use are in ${p.regions.join(', ')}`;
	} catch (e) {
		fallback = `taking the objects the changes use from ${p.regions.join(', ')} failed: ${describe(e)}`;
	}
	const reason = `${p.why} (full download: ${fallback})`;
	const source = await fullSource(extract);
	progress.end(`rebuild: ${reason}`);
	return {
		country,
		levels,
		rebuild: true,
		reason,
		plan: { country, levels, source, previous, backups }
	};
}

async function decideFresh(
	country: string,
	levels: number[],
	extract: Extract | null,
	previous: Map<number, LayerStatus | null>,
	backups: Map<number, LayerStatus>
): Promise<Decision> {
	const store = openStore();
	// Soft-deleted levels (no live status): a usable backup stands in for their last build. It is
	// restored if nothing changed since, and removed when the level is rebuilt.
	const usableBackups = new Map<number, LayerStatus>();
	for (const [level, backup] of backups) {
		const id = layerId(country, level);
		const why = await step('Blob store', unusable(store, backup));
		if (why)
			progress.log(
				`${id}: the backup from ${backup.deletedAt?.slice(0, 10) ?? 'an unknown date'} can't be restored (${why}); building anew`
			);
		else usableBackups.set(level, backup);
	}
	const lastBuild = (level: number) => previous.get(level) ?? usableBackups.get(level) ?? null;
	const md5 = async () =>
		input
			? await md5Of(input)
			: (await step('Geofabrik', fetchText(`${extract!.pbf}.md5`))).trim().split(/\s+/)[0];
	const rebuild = async (reason: string): Promise<Decision> => {
		// A split country: its sub-regions, as of the country's latest diff.
		const source = await fullSource(extract);
		if (source.kind === 'regions') reason += ` (${source.items.length} regions)`;
		progress.end(`rebuild: ${reason}`);
		const plan = { country, levels, source, previous, backups };
		return { country, levels, rebuild: true, reason, plan };
	};
	const unchanged = (reason: string, checkedSequence?: number): Decision => {
		const restore = [...usableBackups].map(([level, backup]) => ({
			level,
			backup,
			checkedSequence
		}));
		const restored = restore.map((r) => layerId(country, r.level)).join(', ');
		progress.end(
			restore.length ? `restore ${restored} from the backup: ${reason}` : `unchanged: ${reason}`
		);
		return { country, levels, rebuild: false, reason, restore };
	};

	/** A rebuild only reported (--check): the build's own check makes the plan. */
	const planless = (
		why: string,
		reason: string,
		patch: {
			from: number;
			needsRegions: string[];
			patched: string;
			gaps: string[];
			before: string[];
		},
		current: number
	): Decision => {
		progress.end(`rebuild: ${reason}`);
		const pending = { why, regions: patch.needsRegions, current, ...patch };
		// The build resumes from here: no plan of its own, but the levels' statuses for storing.
		const plan = {
			country,
			levels,
			source: { kind: 'patch' as const, pbf: '', sequence: current },
			previous,
			backups
		};
		return { country, levels, rebuild: true, reason, pending, plan };
	};
	const needing = (regions: string[]) =>
		`, plus the objects they lack from ${regions.join(', ')} (downloaded by the build)`;

	/**
	 * A rebuild from the stored boundaries (with the daily diffs since applied), if they can be
	 * brought up to date; otherwise from the extract, saying why.
	 */
	const fromBasis = async (why: string): Promise<Decision> => {
		const full = (problem: string) => rebuild(`${why} (full download: ${problem})`);
		const basisBytes = await step('Blob store', store.readFile(basisPath(country)));
		if (!basisBytes) return full('no stored boundaries');
		const basis = resolve(CACHE_DIR, 'check', country, 'basis.osm.pbf');
		await mkdir(dirname(basis), { recursive: true });
		await writeFile(basis, basisBytes);
		const from = await sequenceOf(basis);
		if (from === undefined) return full('the stored boundaries have no sequence number');
		if (!extract!.updates) return full('Geofabrik has no daily diffs for this region');
		const { sequence: current } = await readState(extract!);
		let source = { kind: 'patch' as const, pbf: basis, sequence: from };
		let reason = `${why}: from the stored boundaries (current at ${from})`;
		if (current > from) {
			progress.phase(`Checking ${country}: applying the diffs to the stored boundaries`);
			const patch = await patchBasis(country, extract!, basis, levels, current);
			if ('fallback' in patch) return full(patch.fallback);
			reason = `${why}: from the stored boundaries, ${patchedWith(patch, current)}`;
			if ('needsRegions' in patch)
				return planless(
					`${why}: from the stored boundaries`,
					`${reason}${needing(patch.needsRegions)}`,
					patch,
					current
				);
			source = { kind: 'patch', pbf: patch.pbf, sequence: current };
		}
		progress.end(`rebuild: ${reason}`);
		const plan = { country, levels, source, previous, backups };
		return { country, levels, rebuild: true, reason, plan };
	};

	if (flags.has('--force')) return rebuild('--force');
	if (flags.has('--reprocess')) return fromBasis('--reprocess');
	const statuses = levels.map(lastBuild);
	const missing = levels.filter((l) => !lastBuild(l)?.dataPath);
	if (missing.length)
		return rebuild(`no stored ${missing.map((l) => layerId(country, l)).join(', ')} yet`);
	if (statuses.some((s) => s!.source !== 'geofabrik'))
		return rebuild('a layer was last built from Overpass');
	if (statuses.some((s) => s!.processing !== PROCESSING_VERSION))
		return rebuild('processing changed since the last build');
	if (input) {
		const sum = await md5();
		return statuses.every((s) => s!.sourceMd5 === sum)
			? unchanged(`same input file (md5 ${sum})`)
			: rebuild('different input file');
	}
	const since = Math.min(...statuses.map((s) => s!.checkedSequence ?? s!.sourceSequence ?? NaN));
	if (!Number.isFinite(since)) return rebuild('the last build predates update checks');
	if (!extract!.updates) return rebuild('Geofabrik has no daily diffs for this region');

	const { sequence: current } = await readState(extract!);
	if (current <= since) return unchanged(`no new diffs since ${since}`);
	if (current - since > MAX_DIFFS)
		return rebuild(`${current - since} days of diffs to check; rebuilding instead`);
	const basisBytes = await step('Blob store', store.readFile(basisPath(country)));
	if (!basisBytes) return rebuild('no stored boundary basis');

	progress.phase(`Checking ${country}: ${current - since} daily diff(s) after ${since}`);
	const diffs = await step('Geofabrik', downloadDiffs(extract!, since, current));
	if (!diffs) return rebuild(`a diff after ${since} is no longer on Geofabrik`);
	const basis = resolve(CACHE_DIR, 'check', country, 'basis.osm.pbf');
	await mkdir(dirname(basis), { recursive: true });
	await writeFile(basis, basisBytes);
	const c = await boundaryChanges(country, basis, diffs, levels);
	const n = (count: number, what: string) => `${count} ${what}${count === 1 ? '' : 's'}`;
	const touched = [
		c.tagged && `${n(c.tagged, 'boundary relation')} at our levels`,
		c.relations && `${n(c.relations, 'relation')} we use`,
		c.ways && `${n(c.ways, 'way')} we use`,
		c.nodes && `${n(c.nodes, 'node')} we use`
	].filter(Boolean);
	const days = diffRange(since, current);
	if (touched.length) {
		const why = `${days} change ${touched.join(', ')}`;
		if (flags.has('--full')) return rebuild(`${why} (full download: --full)`);
		progress.phase(`Checking ${country}: applying the diffs to the stored boundaries`);
		const patch = await patchBasis(country, extract!, basis, levels, current);
		if ('fallback' in patch) return rebuild(`${why} (full download: ${patch.fallback})`);
		const reason = `${why} (${patchedWith(patch, current)})`;
		if ('needsRegions' in patch)
			return planless(why, `${reason}${needing(patch.needsRegions)}`, patch, current);
		progress.end(`rebuild: ${reason}`);
		const source = { kind: 'patch' as const, pbf: patch.pbf, sequence: current };
		const plan = { country, levels, source, previous, backups };
		return { country, levels, rebuild: true, reason, plan };
	}
	// Nothing for us: remember how far we've looked, so the next check starts there (restored
	// backups get it when they're restored).
	await step(
		'Blob store',
		Promise.all(
			levels
				.filter((l) => previous.get(l))
				.map((l) =>
					store.setStatus(layerId(country, l), { ...previous.get(l)!, checkedSequence: current })
				)
		)
	);
	return unchanged(`${days} change ${n(c.changed, 'object')}, none of our boundaries`, current);
}
