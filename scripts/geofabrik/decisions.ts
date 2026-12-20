/**
 * Decisions kept between runs (data/geofabrik/decisions/<CC>.json): the GitHub workflow checks for
 * updates in one step and builds in the next, and the build reuses the check's decision, with its
 * patched boundaries, instead of applying the diffs again. A decision is only reused while
 * everything it was made on is the same (`fingerprint`, see updates.ts) and for 12 hours at most.
 */
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { LayerStatus } from '../../src/lib/server/boundary-store';
import { CACHE_DIR } from './context';
import type { Decision } from './updates';

const DIR = resolve(CACHE_DIR, 'decisions');
const MAX_AGE = 12 * 60 * 60 * 1000;
const jsonPath = (country: string) => resolve(DIR, `${country}.json`);
/** A copy of the patched boundaries (the check's own file is reused by the next country's check). */
const pbfPath = (country: string) => resolve(DIR, `${country}.osm.pbf`);

type Saved = {
	fingerprint: string;
	savedAt: string;
	decision: Omit<Decision, 'plan'> & {
		plan?: Omit<NonNullable<Decision['plan']>, 'previous' | 'backups'> & {
			previous: [number, LayerStatus | null][];
			backups: [number, LayerStatus][];
		};
	};
};

export async function saveDecision(country: string, fingerprint: string, decision: Decision) {
	await mkdir(DIR, { recursive: true });
	const copy = async (file: string) => {
		await copyFile(file, pbfPath(country));
		return pbfPath(country);
	};
	const { plan, pending, ...rest } = decision;
	const saved: Saved = {
		fingerprint,
		savedAt: new Date().toISOString(),
		decision: {
			...rest,
			...(pending ? { pending: { ...pending, patched: await copy(pending.patched) } } : {}),
			...(plan
				? {
						plan: {
							...plan,
							source:
								plan.source.kind === 'patch' && plan.source.pbf
									? { ...plan.source, pbf: await copy(plan.source.pbf) }
									: plan.source,
							previous: [...plan.previous],
							backups: [...plan.backups]
						}
					}
				: {})
		}
	};
	await writeFile(jsonPath(country) + '.tmp', JSON.stringify(saved));
	await rename(jsonPath(country) + '.tmp', jsonPath(country));
}

/** The saved decision, if it was made on this fingerprint and isn't too old. */
export async function savedDecision(
	country: string,
	fingerprint: string
): Promise<{ decision: Decision; savedAt: string } | null> {
	const text = await readFile(jsonPath(country), 'utf8').catch(() => null);
	if (!text) return null;
	let saved: Saved;
	try {
		saved = JSON.parse(text) as Saved;
	} catch {
		return null;
	}
	if (saved.fingerprint !== fingerprint) return null;
	if (Date.now() - Date.parse(saved.savedAt) > MAX_AGE) return null;
	// The patched boundaries it points at must still be there.
	const file =
		saved.decision.pending?.patched ??
		(saved.decision.plan?.source.kind === 'patch' ? saved.decision.plan.source.pbf : null);
	if (file && !(await stat(file).catch(() => null))) return null;
	const { plan, ...rest } = saved.decision;
	return {
		savedAt: saved.savedAt,
		decision: {
			...rest,
			...(plan
				? { plan: { ...plan, previous: new Map(plan.previous), backups: new Map(plan.backups) } }
				: {})
		}
	};
}

/** Forgets the country's decision (once it's built). */
export async function dropDecision(country: string) {
	await rm(jsonPath(country), { force: true });
	await rm(pbfPath(country), { force: true });
}
