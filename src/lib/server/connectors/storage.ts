import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { LayerAreas } from '../../areas';
import { DATA_DIR } from '../paths';

/** Where synced data lives locally (gitignored). Swap for a DB later. */
export const TRACKS_DIR = resolve(DATA_DIR, 'tracks');

export type ActivityStatus = 'ok' | 'no-gps' | 'strava-stub' | 'error';

export type ManifestEntry = {
	name: string;
	type: string;
	startTime: string;
	distance?: number;
	status: ActivityStatus;
	/** Union of `areas[*].ids`. */
	boundaryIds: string[];
	/** Areas per boundary layer, with the layer version they were collected against. */
	areas?: LayerAreas;
	error?: string;
};

export type Manifest = {
	connector: string;
	syncedAt: string | null;
	activities: Record<string, ManifestEntry>;
};

export const manifestPath = (connectorId: string) =>
	resolve(TRACKS_DIR, connectorId, 'manifest.json');
export const combinedPath = (connectorId: string) =>
	resolve(TRACKS_DIR, connectorId, 'combined.geojson');
export const activityPath = (connectorId: string, activityId: string) =>
	resolve(TRACKS_DIR, connectorId, 'activities', `${activityId.replace(/[^\w.-]/g, '_')}.geojson`);

export const lockPath = (connectorId: string) => resolve(TRACKS_DIR, connectorId, '.sync.lock');

/** Writes JSON via a temp file + rename, so readers never see a half-written file. */
export function writeJsonAtomic(path: string, data: unknown) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path + '.tmp', JSON.stringify(data));
	renameSync(path + '.tmp', path);
}

function pidAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === 'EPERM';
	}
}

/** Pid holding the connector's lock, if that process is still alive. */
export function lockHolder(connectorId: string): number | null {
	try {
		const pid = Number(readFileSync(lockPath(connectorId), 'utf8'));
		return pid && pidAlive(pid) ? pid : null;
	} catch {
		return null;
	}
}

/**
 * Takes the connector's lock so only one process writes its manifest at a time.
 * Returns 'held' if this process already has it, null if another live process does.
 */
export function tryLock(connectorId: string): 'acquired' | 'held' | null {
	const holder = lockHolder(connectorId);
	if (holder === process.pid) return 'held';
	if (holder) return null;
	const path = lockPath(connectorId);
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) unlinkSync(path); // stale
	try {
		writeFileSync(path, String(process.pid), { flag: 'wx' });
		return 'acquired';
	} catch {
		return null; // someone else won the race
	}
}

export function releaseLock(connectorId: string) {
	try {
		if (Number(readFileSync(lockPath(connectorId), 'utf8')) === process.pid)
			unlinkSync(lockPath(connectorId));
	} catch {
		// already gone
	}
}

/** Connector ids that have a local data directory. */
export async function listConnectorDirs(): Promise<string[]> {
	try {
		const entries = await readdir(TRACKS_DIR, { withFileTypes: true });
		return entries.filter((e) => e.isDirectory()).map((e) => e.name);
	} catch {
		return [];
	}
}
