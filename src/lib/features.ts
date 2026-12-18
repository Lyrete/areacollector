import { dev } from '$app/env';

/**
 * Connectors (intervals.icu sync, the background collector, synced tracks) need the local data
 * folder and CLI, so they're only enabled in `pnpm dev` for now.
 */
export const CONNECTORS_ENABLED = dev;
