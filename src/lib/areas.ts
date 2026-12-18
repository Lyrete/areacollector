/** Areas collected per layer, with the layer version they were collected against. */
export type LayerAreas = Record<string, { version: string; ids: string[] }>;

export type LayerRef = { id: string; version: string };

/** Layers that haven't been collected against yet (or whose data changed since). */
export function pendingLayers<T extends LayerRef>(
	areas: LayerAreas | undefined,
	layers: T[],
	force = false
): T[] {
	return force ? layers : layers.filter((l) => areas?.[l.id]?.version !== l.version);
}

/** All collected ids across layers (OSM ids are globally unique). */
export function unionIds(areas: LayerAreas): string[] {
	return [...new Set(Object.values(areas).flatMap((a) => a.ids))];
}

export function sameIds(a: string[], b: string[]) {
	if (a.length !== b.length) return false;
	const set = new Set(a);
	return b.every((id) => set.has(id));
}
