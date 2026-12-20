'use client';

import { useSyncExternalStore } from 'react';

const noopSubscribe = () => () => undefined;
const afterMount = () => true;
const duringServerRenderAndHydration = () => false;

const LOCALE = 'de-DE';
const MISSING = '\u2013';

export type LocalDateKind = 'date' | 'dateTime';

/**
 * The text of a stored timestamp in the German format. With `utc` the text does
 * not depend on the time zone of the process, which is what a render that must
 * match the server markup needs; without it the zone of the process is used,
 * which in a browser is the user's own.
 */
export function formatDate(value: string | null | undefined, kind: LocalDateKind, utc = false): string {
  if (!value) return MISSING;
  const date = new Date(value);
  const options = utc ? { timeZone: 'UTC' } : undefined;
  return kind === 'date' ? date.toLocaleDateString(LOCALE, options) : date.toLocaleString(LOCALE, options);
}

/**
 * A timestamp that the server renders in UTC. The first browser render uses the
 * server snapshot and shows the same text, so hydration finds identical markup;
 * as soon as the page is interactive the text switches to the user's local time.
 */
export function LocalDate({ value, kind }: { value: string | null | undefined; kind: LocalDateKind }) {
  const mounted = useSyncExternalStore(noopSubscribe, afterMount, duringServerRenderAndHydration);
  return <>{formatDate(value, kind, !mounted)}</>;
}
