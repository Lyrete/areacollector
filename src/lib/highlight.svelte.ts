/**
 * The boundary currently highlighted, shared by the map (mouseover) and lists (row hover),
 * so both show the same highlight. Styling lives in map-style.ts.
 */
class Highlight {
	boundaryId = $state<string | null>(null);

	set(id: string) {
		this.boundaryId = id;
	}

	/** Clears the highlight; with an id, only if that id is still the highlighted one. */
	clear(id?: string) {
		if (id === undefined || this.boundaryId === id) this.boundaryId = null;
	}
}

export const highlight = new Highlight();
