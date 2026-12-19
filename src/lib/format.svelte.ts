/**
 * How dates, percentages and counts are written. Follows the browser's preferred language until
 * the user picks a format in Settings (an English-language browser in Finland would otherwise get
 * US dates); the choice is kept in localStorage. Only formats: the app's text stays English.
 */
import { browser } from '$app/env';

const STORAGE_KEY = 'areacollector:format';

/** The formats offered in Settings ('auto': the browser's preferred language). */
export const FORMAT_CHOICES = [
	{ value: 'auto', label: 'Automatic' },
	{ value: 'en-US', label: 'English (US)' },
	{ value: 'en-GB', label: 'English (UK)' },
	{ value: 'fi-FI', label: 'Suomi' },
	{ value: 'sv-SE', label: 'Svenska' },
	{ value: 'nb-NO', label: 'Norsk' },
	{ value: 'da-DK', label: 'Dansk' },
	{ value: 'de-DE', label: 'Deutsch' },
	{ value: 'fr-FR', label: 'Français' },
	{ value: 'es-ES', label: 'Español' },
	{ value: 'is-IS', label: 'Íslenska' }
] as const;

const browserLocale = () => (browser && navigator.languages?.[0]) || 'en-US';

function readPreference() {
	try {
		const value = localStorage.getItem(STORAGE_KEY);
		return FORMAT_CHOICES.some((c) => c.value === value) ? value! : 'auto';
	} catch {
		return 'auto';
	}
}

/** Formatters for one locale. */
function formatters(locale: string) {
	// Numeric, with the full year (dateStyle 'short' gives US dates a two-digit one).
	const date = new Intl.DateTimeFormat(locale, {
		year: 'numeric',
		month: 'numeric',
		day: 'numeric'
	});
	const percent = new Intl.NumberFormat(locale, {
		style: 'percent',
		minimumFractionDigits: 1,
		maximumFractionDigits: 1
	});
	const count = new Intl.NumberFormat(locale);
	return {
		/** A date (ISO string or Date) without the time. */
		date: (d: string | Date) => date.format(typeof d === 'string' ? new Date(d) : d),
		/** A fraction (0–1) as a percentage with one decimal. */
		percent: (fraction: number) => percent.format(fraction),
		/** A whole number with the locale's grouping. */
		count: (n: number) => count.format(n)
	};
}

class Format {
	preference = $state<string>('auto');
	locale = $derived(this.preference === 'auto' ? browserLocale() : this.preference);
	#f = $derived(formatters(this.locale));

	constructor() {
		if (browser) this.preference = readPreference();
	}

	set(value: string) {
		this.preference = value;
		try {
			if (value === 'auto') localStorage.removeItem(STORAGE_KEY);
			else localStorage.setItem(STORAGE_KEY, value);
		} catch {
			// storage unavailable: the choice just won't persist
		}
	}

	date = (d: string | Date) => this.#f.date(d);
	percent = (fraction: number) => this.#f.percent(fraction);
	count = (n: number) => this.#f.count(n);
	/** "1 visit", "12 visits" (the app's text is English; the number follows the format). */
	visits = (n: number) => `${this.count(n)} ${n === 1 ? 'visit' : 'visits'}`;

	/** A sample of a choice's formats, for the Settings menu. */
	sample(value: string) {
		const f = formatters(value === 'auto' ? browserLocale() : value);
		return `${f.date(new Date())} · ${f.percent(0.123)}`;
	}
}

export const format = new Format();
