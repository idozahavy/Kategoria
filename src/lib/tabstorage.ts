/**
 * sessionStorage as JSON, never throwing. It belongs to this tab alone and
 * survives its reloads (and the mobile browser discarding the tab), so it holds
 * what only this tab was doing. Unavailable or corrupt reads as nothing stored.
 */

export function readTabStorage(key: string): unknown {
  try {
    const raw = sessionStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export function writeTabStorage(key: string, value: unknown): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable or full: a reload just won't pick up where it was
  }
}

export function removeTabStorage(key: string): void {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // storage unavailable: nothing was stored
  }
}
