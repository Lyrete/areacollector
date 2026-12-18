/**
 * Light / dark theme (UI and basemap). Follows the system until the user picks one in Settings;
 * the choice is kept in localStorage. src/app.html applies the same logic before first paint to
 * avoid a flash. Ported from route-analyzer.
 */
import { browser } from '$app/env';

export type ResolvedTheme = 'light' | 'dark';
export type ThemePreference = ResolvedTheme | 'system';

/** Keep in sync with the inline script in src/app.html. */
export const THEME_STORAGE_KEY = 'areacollector:theme';

function readPreference(): ThemePreference {
	try {
		const value = localStorage.getItem(THEME_STORAGE_KEY);
		return value === 'light' || value === 'dark' ? value : 'system';
	} catch {
		return 'system';
	}
}

class Theme {
	preference = $state<ThemePreference>('system');
	#systemDark = $state(false);
	resolved: ResolvedTheme = $derived(
		this.preference === 'system' ? (this.#systemDark ? 'dark' : 'light') : this.preference
	);

	constructor() {
		if (!browser) return;
		const media = matchMedia('(prefers-color-scheme: dark)');
		this.preference = readPreference();
		this.#systemDark = media.matches;
		media.addEventListener('change', (e) => {
			this.#systemDark = e.matches;
			this.#apply();
		});
	}

	set(next: ThemePreference) {
		this.preference = next;
		try {
			if (next === 'system') localStorage.removeItem(THEME_STORAGE_KEY);
			else localStorage.setItem(THEME_STORAGE_KEY, next);
		} catch {
			// Not persisted; still applies for this session.
		}
		this.#apply();
	}

	#apply() {
		const root = document.documentElement;
		root.classList.toggle('dark', this.resolved === 'dark');
		root.style.colorScheme = this.resolved;
	}
}

export const theme = new Theme();
