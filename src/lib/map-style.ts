import type {
	ExpressionSpecification,
	FillLayerSpecification,
	LineLayerSpecification
} from 'maplibre-gl';
import type { ResolvedTheme } from './theme.svelte.ts';

/**
 * Map styling, in one place: basemaps, boundary paint (collected / highlighted via feature-state),
 * track lines, and the matching class for highlighted rows in lists. Per theme.
 */
export const BASEMAPS: Record<ResolvedTheme, string> = {
	light: 'https://tiles.openfreemap.org/styles/positron',
	dark: 'https://tiles.openfreemap.org/styles/dark'
};

const PALETTE = {
	light: {
		collected: '#0d9488',
		collectedLine: '#0f766e',
		uncollected: '#64748b',
		uncollectedLine: '#475569',
		// fill opacity: [collected, collected + highlighted, uncollected, uncollected + highlighted]
		opacity: [0.5, 0.65, 0.1, 0.25],
		syncedTrack: '#2563eb',
		uploadedTrack: '#e11d48'
	},
	dark: {
		collected: '#14b8a6',
		collectedLine: '#2dd4bf',
		uncollected: '#94a3b8',
		uncollectedLine: '#94a3b8',
		opacity: [0.45, 0.65, 0.08, 0.25],
		syncedTrack: '#60a5fa',
		uploadedTrack: '#fb7185'
	}
} satisfies Record<ResolvedTheme, unknown>;

const isCollected: ExpressionSpecification = ['boolean', ['feature-state', 'collected'], false];
/** Set by the shared highlight (map mouseover or hovering the item in a list). */
const isHighlighted: ExpressionSpecification = ['boolean', ['feature-state', 'hover'], false];

export function boundaryFillPaint(theme: ResolvedTheme): FillLayerSpecification['paint'] {
	const p = PALETTE[theme];
	const [c, cHi, u, uHi] = p.opacity;
	return {
		'fill-color': ['case', isCollected, p.collected, p.uncollected],
		'fill-opacity': [
			'case',
			isCollected,
			['case', isHighlighted, cHi, c],
			['case', isHighlighted, uHi, u]
		]
	};
}

export function boundaryLinePaint(theme: ResolvedTheme): LineLayerSpecification['paint'] {
	const p = PALETTE[theme];
	return {
		'line-color': ['case', isCollected, p.collectedLine, p.uncollectedLine],
		'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.5, 10, 1.5],
		'line-opacity': theme === 'dark' ? 0.6 : 0.8
	};
}

export function trackLinePaint(
	theme: ResolvedTheme,
	kind: 'synced' | 'uploaded'
): LineLayerSpecification['paint'] {
	const p = PALETTE[theme];
	return kind === 'synced'
		? { 'line-color': p.syncedTrack, 'line-width': 1.5 }
		: { 'line-color': p.uploadedTrack, 'line-width': 2.5 };
}

/** Classes for a list row whose area is highlighted (e.g. while hovering it on the map). */
export const HIGHLIGHT_ROW_CLASS = 'bg-muted text-foreground';
