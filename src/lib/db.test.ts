import { type IDBPDatabase, openDB, type OpenDBCallbacks } from 'idb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { GameState, PlayerProfile } from './types';

// The browser's IndexedDB is the boundary: `idb` is replaced by an in-memory
// stand-in, and db.ts keeps its connection in module state, so every case
// imports a fresh copy of the module.
vi.mock('idb', () => ({ openDB: vi.fn() }));

type Row = { id?: string; key?: string };

/** The rows outlive a connection, like the real database does. */
let rows = new Map<string, Map<string, Row>>();

function table(name: string): Map<string, Row> {
  let found = rows.get(name);
  if (!found) {
    found = new Map();
    rows.set(name, found);
  }
  return found;
}

function objectStore(name: string) {
  return {
    get: (key: string) => Promise.resolve(structuredClone(table(name).get(key))),
    put: (row: Row) => {
      table(name).set(row.id ?? row.key ?? '', structuredClone(row));
      return Promise.resolve();
    },
  };
}

function fakeConnection() {
  return {
    close: vi.fn(),
    get: (name: string, key: string) => objectStore(name).get(key),
    getAll: (name: string) => Promise.resolve([...table(name).values()]),
    put: (name: string, row: Row) => objectStore(name).put(row),
    transaction: (name: string) => ({
      store: objectStore(name),
      objectStore: () => objectStore(name),
      done: Promise.resolve(),
    }),
  };
}

function connectTo(connection: ReturnType<typeof fakeConnection>): void {
  vi.mocked(openDB).mockResolvedValueOnce(connection as unknown as IDBPDatabase);
}

/** The callbacks db.ts gave to its nth openDB call. */
function callbacks(call: number): OpenDBCallbacks<unknown> {
  const given = vi.mocked(openDB).mock.calls[call]?.[2];
  if (!given) throw new Error('openDB was not called');
  return given;
}

async function loadDb(): Promise<typeof import('./db')> {
  vi.resetModules();
  return import('./db');
}

function makeGame(overrides: Partial<GameState> = {}): GameState {
  return {
    id: 'g1',
    createdAt: 1,
    updatedAt: 1,
    settings: {
      language: 'en',
      mode: 'classic',
      scoring: 'unique',
      validation: 'none',
      categories: [{ id: 'animal', nameKey: 'animal' }],
      roundCount: 2,
      timerSeconds: null,
    },
    players: [{ id: 'p1', name: 'Ada', colorIndex: 1 }],
    rounds: [],
    currentRound: 0,
    usedLetters: [],
    status: 'playing',
    ...overrides,
  };
}

beforeEach(() => {
  rows = new Map();
  vi.mocked(openDB).mockReset();
});

describe('the database connection', () => {
  it('is opened once and shared', async () => {
    connectTo(fakeConnection());
    const { loadGame, saveGame } = await loadDb();
    await Promise.all([saveGame(makeGame()), loadGame('g1')]);
    await expect(loadGame('g1')).resolves.toMatchObject({ id: 'g1' });
    expect(openDB).toHaveBeenCalledTimes(1);
  });

  it('is tried again after a failed open', async () => {
    vi.mocked(openDB).mockRejectedValueOnce(new Error('blocked'));
    connectTo(fakeConnection());
    const { loadGame, saveGame } = await loadDb();
    await expect(saveGame(makeGame())).rejects.toThrow('blocked');
    await saveGame(makeGame());
    await expect(loadGame('g1')).resolves.toMatchObject({ id: 'g1' });
    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it('is reopened after the browser terminated it', async () => {
    connectTo(fakeConnection());
    connectTo(fakeConnection());
    const { loadGame, saveGame } = await loadDb();
    await saveGame(makeGame());
    callbacks(0).terminated?.();
    await expect(loadGame('g1')).resolves.toMatchObject({ id: 'g1' });
    expect(openDB).toHaveBeenCalledTimes(2);
    // A late event from the old connection must not drop the new one.
    callbacks(0).terminated?.();
    await loadGame('g1');
    expect(openDB).toHaveBeenCalledTimes(2);
  });

  it('is closed when another tab needs to upgrade the database', async () => {
    const connection = fakeConnection();
    connectTo(connection);
    connectTo(fakeConnection());
    const { loadGame } = await loadDb();
    await loadGame('g1');
    callbacks(0).blocking?.(3, 4, {} as IDBVersionChangeEvent);
    await vi.waitFor(() => {
      expect(connection.close).toHaveBeenCalledTimes(1);
    });
    await loadGame('g1');
    expect(openDB).toHaveBeenCalledTimes(2);
  });
});

describe('saveGame', () => {
  const recorded = [{ playerId: 'p1', points: 10, won: false }];

  it('keeps the results another tab already recorded for this game', async () => {
    connectTo(fakeConnection());
    const { loadGame, saveGame } = await loadDb();
    await saveGame(makeGame({ status: 'finished', recordedResults: recorded }));
    await saveGame(makeGame()); // a tab that loaded the game before it ended
    await expect(loadGame('g1')).resolves.toMatchObject({
      status: 'playing',
      recordedResults: recorded,
    });
  });

  it('a load started before a save sees the game as it was (the scoreboard relies on it)', async () => {
    connectTo(fakeConnection());
    const { loadGame, saveGame } = await loadDb();
    await saveGame(makeGame());
    const before = loadGame('g1');
    await saveGame(makeGame({ status: 'finished', recordedResults: recorded }));
    expect((await before)?.recordedResults).toBeUndefined();
  });

  it('newly recorded results replace the stored ones', async () => {
    connectTo(fakeConnection());
    const { loadGame, saveGame } = await loadDb();
    await saveGame(makeGame({ recordedResults: recorded }));
    const now = [{ playerId: 'p1', points: 25, won: false }];
    await saveGame(makeGame({ recordedResults: now }));
    await expect(loadGame('g1')).resolves.toMatchObject({ recordedResults: now });
  });
});

describe('touchProfile', () => {
  async function avatarAfter(avatar: string | null | undefined): Promise<PlayerProfile> {
    connectTo(fakeConnection());
    const { listProfiles, touchProfile } = await loadDb();
    await touchProfile('Ada', '🦊');
    await touchProfile('Ada', avatar);
    const [profile] = await listProfiles();
    if (!profile) throw new Error('profile missing');
    return profile;
  }

  it('sets a new picture, and leaves it alone when none is given', async () => {
    expect((await avatarAfter('🐼')).avatar).toBe('🐼');
    rows = new Map();
    expect((await avatarAfter(undefined)).avatar).toBe('🦊');
  });

  it('null means the player removed the picture', async () => {
    expect(await avatarAfter(null)).not.toHaveProperty('avatar');
  });
});
