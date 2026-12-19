/**
 * Soft-deleted layers: their status and data moved under deleted/ (deletedPath), where the app never
 * looks. A rebuild restores the backup if Geofabrik's daily diffs since show no change to it
 * (updates.ts); a hard delete removes it.
 */
import {
	deletedPath,
	PROCESSING_VERSION,
	statusPath,
	type BoundaryStore,
	type LayerStatus
} from '../../src/lib/server/boundary-store';

const backupStatusPath = (id: string) => deletedPath(statusPath(id));

/** The layer's backup status, or null if it has none. */
export async function readBackup(store: BoundaryStore, id: string): Promise<LayerStatus | null> {
	const bytes = await store.readFile(backupStatusPath(id));
	if (!bytes) return null;
	try {
		return JSON.parse(new TextDecoder().decode(bytes)) as LayerStatus;
	} catch {
		// Unreadable: treated as a backup without data (removed by the next rebuild or hard delete).
		return { state: 'error', processing: 0 };
	}
}

/** Why a backup can't stand in for a rebuild (null if it can). */
export async function unusable(store: BoundaryStore, backup: LayerStatus) {
	if (backup.source !== 'geofabrik') return 'it was built from Overpass';
	if (backup.processing !== PROCESSING_VERSION) return 'processing changed since it was built';
	if (!backup.dataPath || !(await store.hasFile(backup.dataPath))) return 'its data is missing';
	return null;
}

/** Removes the backup: data first, so a half-done removal never leaves a status without its data. */
export async function removeBackup(store: BoundaryStore, id: string, backup: LayerStatus) {
	if (backup.dataPath) await store.deleteFile(backup.dataPath);
	await store.deleteFile(backupStatusPath(id));
}

/**
 * Moves the live layer to its backup (replacing an older one). The live status goes last: until
 * then the layer is still served, and an interrupted move leaves a backup that fails `unusable`.
 */
export async function softDelete(
	store: BoundaryStore,
	id: string,
	live: LayerStatus,
	old: LayerStatus | null
) {
	if (old) await removeBackup(store, id, old);
	const dataPath = live.dataPath ? deletedPath(live.dataPath) : undefined;
	const backup: LayerStatus = { ...live, dataPath, deletedAt: new Date().toISOString() };
	await store.putFile(backupStatusPath(id), new TextEncoder().encode(JSON.stringify(backup)));
	if (live.dataPath && (await store.hasFile(live.dataPath)))
		await store.moveFile(live.dataPath, dataPath!);
	await store.deleteFile(statusPath(id));
}

/** Deletes the live layer and its backup, whichever exist. */
export async function hardDelete(
	store: BoundaryStore,
	id: string,
	live: LayerStatus | null,
	backup: LayerStatus | null
) {
	if (live?.dataPath) await store.deleteFile(live.dataPath);
	if (live) await store.deleteFile(statusPath(id));
	if (backup) await removeBackup(store, id, backup);
}

/** Puts a backup back as the live layer, with `changes` (such as how far the diffs were checked). */
export async function restoreBackup(
	store: BoundaryStore,
	id: string,
	backup: LayerStatus,
	changes: Partial<LayerStatus> = {}
) {
	const dataPath = backup.dataPath!.replace(/^deleted\//, '');
	await store.moveFile(backup.dataPath!, dataPath);
	const status: LayerStatus = { ...backup, ...changes, dataPath };
	delete status.deletedAt;
	await store.setStatus(id, status);
	await store.deleteFile(backupStatusPath(id));
}
