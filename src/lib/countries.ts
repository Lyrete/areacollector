/**
 * ISO 3166-1 country codes and English names (i18n-iso-countries, English locale only).
 */
import countries from 'i18n-iso-countries';
import en from 'i18n-iso-countries/langs/en.json';

countries.registerLocale(en);

/**
 * The alpha-2 code for a country given as an alpha-2 code (`FI`), an alpha-3 code (`FIN`) or an
 * English name (`Finland`, `united-kingdom`); case-insensitive. Null if it isn't a country.
 */
export function toAlpha2(input: string): string | null {
	const value = input.trim();
	if (/^[A-Za-z]{2}$/.test(value)) {
		const code = value.toUpperCase();
		return countries.isValid(code) ? code : null;
	}
	if (/^[A-Za-z]{3}$/.test(value)) {
		const code = countries.alpha3ToAlpha2(value.toUpperCase());
		if (code) return code;
	}
	// Names: hyphens or underscores stand for spaces (handy on the command line).
	const name = value.replace(/[-_]+/g, ' ');
	return countries.getSimpleAlpha2Code(name, 'en') ?? countries.getAlpha2Code(name, 'en') ?? null;
}

/** The English name of an alpha-2 code ("Finland"), or the code itself if unknown. */
export function countryName(alpha2: string): string {
	return countries.getName(alpha2, 'en') ?? alpha2;
}
