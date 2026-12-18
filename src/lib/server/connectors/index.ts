import { intervals } from './intervals';
import type { Connector } from './types';

export type { ActivitySummary, Connector, EnvVar, SkipReason } from './types';

/** All available connectors. Add new ones here. */
export const connectors: Record<string, Connector> = {
	[intervals.id]: intervals
};

export function getConnector(id: string): Connector | undefined {
	return Object.hasOwn(connectors, id) ? connectors[id] : undefined;
}
