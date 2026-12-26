import { type Readable, writable } from 'svelte/store';

import { readStorage, writeStorage } from './storage';

/** Light/dark theme — dark values live under [data-theme="dark"] in the design tokens. */
export type Theme = 'light' | 'dark';

const THEME_STORAGE_KEY = 'categories-theme';

function savedTheme(): Theme | null {
  const saved = readStorage(THEME_STORAGE_KEY);
  return saved === 'light' || saved === 'dark' ? saved : null;
}

const deviceDark = window.matchMedia('(prefers-color-scheme: dark)');
const saved = savedTheme();
/** Kept beside the storage: a choice counts for this visit even when it can't be saved. */
let isChosen = saved !== null;

/** The player's own choice first, then whatever the device shows. */
const store = writable<Theme>(saved ?? (deviceDark.matches ? 'dark' : 'light'));
export const theme: Readable<Theme> = { subscribe: store.subscribe };

// Phones switch to dark in the evening: without a choice, the app goes along.
deviceDark.addEventListener('change', (e) => {
  if (!isChosen) store.set(e.matches ? 'dark' : 'light');
});

/**
 * The player tapped a theme: from now on it stays, on this visit and the next.
 * Only this is stored. Storing the detected theme would pin it on the first
 * visit and stop the app from following the device.
 */
export function chooseTheme(value: Theme): void {
  isChosen = true;
  writeStorage(THEME_STORAGE_KEY, value);
  store.set(value);
}
