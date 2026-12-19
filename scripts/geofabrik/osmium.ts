/** Running osmium, and what its output says about a file of boundary objects. */
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

export const run = promisify(execFile);

export const BORDER_LEVEL = 2; // the country's border, used to keep boundaries inside the country
/** The country's regions: its area when the border relation is cut off (see inCountry). */
export const REGION_LEVELS = [3, 4];
export const SEQUENCE_HEADER = 'osmosis_replication_sequence_number';
export const TIMESTAMP_HEADER = 'osmosis_replication_timestamp';

/** The replication timestamp in an extract's header ("2026-12-18T21:21:19Z"; undefined if none). */
export async function timestampOf(pbf: string) {
	const { stdout } = await run('osmium', [
		'fileinfo',
		'-g',
		`header.option.${TIMESTAMP_HEADER}`,
		pbf
	]).catch(() => ({ stdout: '' }));
	return stdout.trim() || undefined;
}

/** Runs osmium getid, which exits with 1 when some ids aren't in the file (a normal outcome). */
export async function getid(args: string[]) {
	await run('osmium', ['getid', ...args]).catch((e: { code?: number }) => {
		if (e.code !== 1) throw e;
	});
}

/** The relations at our levels (and the border) with their ways and nodes, as `out`. */
export async function atLevels(pbf: string, out: string, levels: number[]) {
	const wanted = [...new Set([...levels, BORDER_LEVEL])].join(',');
	await run('osmium', ['tags-filter', pbf, `r/admin_level=${wanted}`, '-o', out, '--overwrite']);
	return out;
}

/**
 * What the boundaries at our levels refer to but the file lacks: ways of relations, and nodes of
 * ways (the geometry). Label and admin-centre nodes, and subarea relations, don't matter.
 */
export async function missingGeometry(pbf: string) {
	return new Set(
		(await missingRefs(pbf))
			.filter(({ missing, by }) => missing[0] === 'w' || by[0] === 'w')
			.map(({ missing }) => missing)
	);
}

/** Every reference the file can't resolve, as { missing: 'w11', by: 'r100' }. */
export async function missingRefs(pbf: string) {
	// check-refs exits with 1 when something is missing, and lists it as "w11 in r100".
	const refs: { missing: string; by: string }[] = [];
	await osmiumLines(
		['check-refs', '-r', '--show-ids', pbf],
		(line) => {
			const m = /^([nwr]\d+) in ([wr]\d+)$/.exec(line.trim());
			if (m) refs.push({ missing: m[1], by: m[2] });
		},
		[0, 1]
	);
	return refs;
}

/** Runs osmium, handing each line of its output to `onLine` (no limit on the output's size). */
export async function osmiumLines(args: string[], onLine: (line: string) => void, okCodes = [0]) {
	const child = spawn('osmium', args, { stdio: ['ignore', 'pipe', 'pipe'] });
	let stderr = '';
	child.stderr.on('data', (d) => (stderr = (stderr + d).slice(-2000)));
	const exited = new Promise<number>((done, fail) => {
		child.on('error', fail);
		child.on('close', (code) => done(code ?? 1));
	});
	for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity }))
		onLine(line);
	const code = await exited;
	if (!okCodes.includes(code))
		throw new Error(`osmium ${args[0]} failed (exit ${code}): ${stderr.trim()}`);
}

/** Tags of an OPL line ("… Tkey=value,key2=value2 …", special characters as %hex%). */
export function oplTags(line: string): Record<string, string> {
	const field =
		line
			.split(' ')
			.find((f) => f.startsWith('T'))
			?.slice(1) ?? '';
	const decode = (s: string) =>
		s.replace(/%([0-9a-fA-F]+)%/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));
	return Object.fromEntries(
		field
			.split(',')
			.filter(Boolean)
			.map((kv) => kv.split('=').map(decode) as [string, string])
	);
}

/** The replication sequence in an extract's header (undefined if it has none). */
export async function sequenceOf(pbf: string) {
	const { stdout } = await run('osmium', [
		'fileinfo',
		'-g',
		`header.option.${SEQUENCE_HEADER}`,
		pbf
	]).catch(() => ({ stdout: '' }));
	const seq = Number(stdout.trim());
	return stdout.trim() && Number.isFinite(seq) ? seq : undefined;
}
