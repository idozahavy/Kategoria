import { get } from 'svelte/store';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface Environment {
  store: Map<string, string>;
  /** The device switches between light and dark while the app is open. */
  setDeviceDark: (isDark: boolean) => void;
}

function stubEnvironment(saved: string | null, prefersDark: boolean): Environment {
  const store = new Map<string, string>();
  if (saved !== null) store.set('categories-theme', saved);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  const listeners: ((e: { matches: boolean }) => void)[] = [];
  vi.stubGlobal('window', {
    matchMedia: () => ({
      matches: prefersDark,
      addEventListener: (_type: string, cb: (e: { matches: boolean }) => void) => {
        listeners.push(cb);
      },
    }),
  });
  return {
    store,
    setDeviceDark: (isDark) => {
      for (const cb of listeners) cb({ matches: isDark });
    },
  };
}

/** The module reads its initial theme at import time, so each case gets a fresh import. */
async function loadTheme(): Promise<typeof import('./theme')> {
  vi.resetModules();
  return import('./theme');
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('theme', () => {
  it('uses the saved choice over the device preference', async () => {
    stubEnvironment('light', true);
    const { theme } = await loadTheme();
    expect(get(theme)).toBe('light');
  });

  it('follows the device preference when nothing is saved', async () => {
    stubEnvironment(null, true);
    expect(get((await loadTheme()).theme)).toBe('dark');
    stubEnvironment(null, false);
    expect(get((await loadTheme()).theme)).toBe('light');
  });

  it('ignores a corrupt saved value', async () => {
    stubEnvironment('neon', false);
    const { theme } = await loadTheme();
    expect(get(theme)).toBe('light');
  });

  it('keeps following the device while the app is open, and stores nothing', async () => {
    const { store, setDeviceDark } = stubEnvironment(null, false);
    const { theme } = await loadTheme();
    setDeviceDark(true);
    expect(get(theme)).toBe('dark');
    setDeviceDark(false);
    expect(get(theme)).toBe('light');
    expect(store.has('categories-theme')).toBe(false);
  });

  it('stays with a tapped theme from then on, also for the next visit', async () => {
    const { store, setDeviceDark } = stubEnvironment(null, false);
    const { chooseTheme, theme } = await loadTheme();
    chooseTheme('light');
    expect(store.get('categories-theme')).toBe('light');
    setDeviceDark(true);
    expect(get(theme)).toBe('light');
  });

  it('keeps a tapped theme for the visit when it cannot be saved', async () => {
    const { setDeviceDark } = stubEnvironment(null, false);
    vi.stubGlobal('localStorage', undefined);
    const { chooseTheme, theme } = await loadTheme();
    chooseTheme('dark');
    setDeviceDark(false);
    expect(get(theme)).toBe('dark');
  });
});
