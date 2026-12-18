/**
 * Collects synced activities against the boundary layers they haven't been collected against
 * yet (the dev server does this automatically in the background).
 *
 *   pnpm collect [connector…] [--force] [--progress=auto|bar|ci] [--progress-interval=10]
 *
 *   --force   re-collect every activity against every cached layer
 */
import { collectPending } from '../src/lib/server/collection';
import { createProgress, parseProgressArgs } from './lib/progress';

const { mode, intervalSec, rest: args } = parseProgressArgs(process.argv.slice(2));
const connectors = args.filter((a) => !a.startsWith('--'));
const progress = createProgress({ name: 'collect', mode, intervalSec });

let current: string | null = null;
const result = await collectPending({
	connectors: connectors.length ? connectors : undefined,
	force: args.includes('--force'),
	onProgress: (p) => {
		if (p.done === 0) {
			if (current) progress.end();
			current = p.connector;
			progress.phase(`Collecting ${p.connector} (${p.layers.join(', ')})`, {
				done: 0,
				total: p.total
			});
		} else progress.update({ done: p.done, total: p.total });
	}
});
if (current) progress.end();

if (result.layers.length === 0) console.log('No boundaries cached: run `pnpm data:fetch` first.');
else
	console.log(
		`Layers: ${result.layers.join(', ')}. Collected ${result.processed} activities (${result.changed} changed).`
	);
if (result.skipped.length)
	console.log(`Skipped (being synced by another process): ${result.skipped.join(', ')}`);
