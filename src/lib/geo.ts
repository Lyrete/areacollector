const regionNames =
	typeof Intl !== 'undefined' ? new Intl.DisplayNames(undefined, { type: 'region' }) : null;

/** Localised country name for an ISO 3166-1 alpha-2 code. */
export function countryName(code: string) {
	try {
		return regionNames?.of(code) ?? code;
	} catch {
		return code;
	}
}

/** Flag emoji for an ISO 3166-1 alpha-2 code. */
export function flag(code: string) {
	return String.fromCodePoint(
		...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)
	);
}
