/** Which layers a run is about: the arguments, or every stored layer plus the defaults. */
import { DEFAULT_LAYERS, layerId } from '../../src/lib/config';
import { toAlpha2 } from '../../src/lib/countries';
import { describe, fail, ids, input, progress, step, openStore } from './context';

export type Target = { country: string; level: number };

/** Without layer arguments: every layer in the store, plus the defaults (built even before they exist). */
export async function storedAndDefaultLayers(): Promise<Target[]> {
	const stored = await step('Blob store', openStore().listLayers());
	const ids = new Set(stored);
	const newDefaults = DEFAULT_LAYERS.filter((t) => !ids.has(layerId(t.country, t.level)));
	const targets = [
		...stored.map((id) => {
			const [country, level] = id.split('-');
			return { country, level: Number(level) };
		}),
		...newDefaults
	];
	progress.log(
		`Layers: ${targets.map((t) => layerId(t.country, t.level)).join(', ')} (${stored.length} stored, ${newDefaults.length} new default${newDefaults.length === 1 ? '' : 's'})`
	);
	return targets;
}

export async function parseTargets(): Promise<Map<string, number[]>> {
	const unknown: string[] = [];
	const targets: Target[] = ids.length
		? ids.flatMap((id) => {
				// Country (code or name, which may contain hyphens), then the level after the last hyphen.
				const m = /^(.+)-(\d{1,2})$/.exec(id);
				if (!m) fail(`Expected layers like FI-8, FIN-8 or finland-8, got "${id}"`);
				const country = toAlpha2(m[1]);
				if (!country) {
					unknown.push(id);
					return [];
				}
				return [{ country, level: Number(m[2]) }];
			})
		: await storedAndDefaultLayers().catch((e) =>
				fail(`Couldn't list the stored layers: ${describe(e)}`)
			);
	if (unknown.length)
		fail(
			`Not an ISO 3166 country code or English country name: ${unknown.map((u) => `"${u}"`).join(', ')}`
		);
	const byCountry = new Map<string, number[]>();
	for (const t of targets) {
		const levels = byCountry.get(t.country) ?? [];
		if (!levels.includes(t.level)) byCountry.set(t.country, [...levels, t.level]);
	}
	if (input && byCountry.size > 1) fail('--input takes one country’s layers only');
	return byCountry;
}
