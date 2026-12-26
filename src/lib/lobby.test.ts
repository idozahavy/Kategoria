import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { forgetLobby, readSavedLobby, rememberLobby } from './lobby';

const LOBBY_KEY = 'categories-lobby';
/** Browsers give sessionStorage about 5 MB; the host keeps up to 400 KB per photo. */
const QUOTA = 1_000_000;

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (v.length > QUOTA) throw new Error('QuotaExceededError');
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the lobby this tab hosts', () => {
  it('comes back after a reload with its code and seats', () => {
    rememberLobby('ABCD', [
      { playerId: 'guest-1', name: 'Ida', avatar: '🦊', deviceId: 'dev-1' },
      { playerId: 'guest-2', name: 'Noa', isAway: true },
    ]);
    expect(readSavedLobby()).toEqual({
      code: 'ABCD',
      guests: [
        { playerId: 'guest-1', name: 'Ida', avatar: '🦊', deviceId: 'dev-1' },
        { playerId: 'guest-2', name: 'Noa', avatar: undefined, deviceId: undefined },
      ],
    });
  });

  it('is remembered before the first phone joins: the code is already out', () => {
    rememberLobby('ABCD', []);
    expect(readSavedLobby()).toEqual({ code: 'ABCD', guests: [] });
  });

  it('is remembered in spite of photos too big to store', () => {
    const photo = `data:image/webp;base64,${'A'.repeat(390_000)}`;
    rememberLobby(
      'ABCD',
      ['Ida', 'Noa', 'Ido'].map((name) => ({ playerId: name, name, avatar: photo })),
    );
    expect(readSavedLobby()?.guests.map((g) => g.name)).toEqual(['Ida', 'Noa', 'Ido']);
  });

  it('is gone once forgotten', () => {
    rememberLobby('ABCD', []);
    forgetLobby();
    expect(readSavedLobby()).toBeNull();
  });

  it('ignores a corrupt record', () => {
    for (const raw of [
      '{not json',
      '"ABCD"',
      '{"code":"ABCD"}',
      '{"code":"12","guests":[]}',
      '{"code":7,"guests":[]}',
    ]) {
      store.set(LOBBY_KEY, raw);
      expect(readSavedLobby()).toBeNull();
    }
  });

  it('drops a seat it cannot read and keeps the others', () => {
    store.set(
      LOBBY_KEY,
      JSON.stringify({
        code: 'ABCD',
        guests: [null, { playerId: 'guest-1' }, { playerId: 'guest-2', name: 'Noa', avatar: 5 }],
      }),
    );
    expect(readSavedLobby()?.guests).toEqual([
      { playerId: 'guest-2', name: 'Noa', avatar: undefined, deviceId: undefined },
    ]);
  });

  it('is simply not remembered without a storage', () => {
    vi.unstubAllGlobals();
    vi.stubGlobal('sessionStorage', undefined);
    expect(() => {
      rememberLobby('ABCD', []);
      forgetLobby();
    }).not.toThrow();
    expect(readSavedLobby()).toBeNull();
  });
});
