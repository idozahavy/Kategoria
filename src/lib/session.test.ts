import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createGame } from './game';
import { isWorthRestoring, persistActiveGame, readActiveGameId } from './session';
import type { GameSettings, GameState } from './types';

function stubStorage(name: 'localStorage' | 'sessionStorage'): Map<string, string> {
  const store = new Map<string, string>();
  vi.stubGlobal(name, {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
  });
  return store;
}

function makeGame(settings: Partial<GameSettings> = {}): GameState {
  return createGame(
    {
      language: 'en',
      mode: 'classic',
      scoring: 'unique',
      validation: 'none',
      categories: [{ id: 'animal', nameKey: 'animal' }],
      roundCount: 1,
      timerSeconds: null,
      ...settings,
    },
    [{ id: 'p1', name: 'Ada', colorIndex: 1 }],
  );
}

beforeEach(() => {
  stubStorage('localStorage');
  stubStorage('sessionStorage');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('persistActiveGame', () => {
  it('remembers the game while a game screen is showing', () => {
    const game = makeGame();
    persistActiveGame('round', game);
    expect(readActiveGameId()).toBe(game.id);
    persistActiveGame('review', game);
    expect(readActiveGameId()).toBe(game.id);
  });

  it('forgets it on non-game screens or without a game', () => {
    const game = makeGame();
    persistActiveGame('round', game);
    persistActiveGame('home', game);
    expect(readActiveGameId()).toBeNull();
    persistActiveGame('round', null);
    expect(readActiveGameId()).toBeNull();
  });

  it('forgets a finished game so a reload lands on home, not the scoreboard', () => {
    const game = makeGame();
    persistActiveGame('scoreboard', game);
    expect(readActiveGameId()).toBe(game.id);
    persistActiveGame('scoreboard', { ...game, status: 'finished' });
    expect(readActiveGameId()).toBeNull();
  });
});

describe('a finished phones-join game', () => {
  function finishedRoom(): GameState {
    return { ...makeGame({ isRemote: true, roomCode: 'ABCD' }), status: 'finished' };
  }

  it('is found again by a reload: its phones are waiting for "Play again"', () => {
    const game = finishedRoom();
    persistActiveGame('scoreboard', game);
    expect(readActiveGameId()).toBe(game.id);
  });

  it('does not open in place of Home on a later visit', () => {
    persistActiveGame('scoreboard', finishedRoom());
    stubStorage('sessionStorage'); // a new tab: only localStorage is still there
    expect(readActiveGameId()).toBeNull();
  });

  it('is forgotten on the way Home, and once the rematch runs', () => {
    persistActiveGame('scoreboard', finishedRoom());
    persistActiveGame('home', finishedRoom());
    expect(readActiveGameId()).toBeNull();

    persistActiveGame('scoreboard', finishedRoom());
    const rematch = makeGame({ isRemote: true, roomCode: 'ABCD' });
    persistActiveGame('round', rematch);
    expect(readActiveGameId()).toBe(rematch.id);
  });
});

describe('isWorthRestoring', () => {
  it('restores running games, and finished ones only when they have a room', () => {
    const local = makeGame();
    const remote = makeGame({ isRemote: true, roomCode: 'ABCD' });
    expect(isWorthRestoring(local)).toBe(true);
    expect(isWorthRestoring(remote)).toBe(true);
    expect(isWorthRestoring({ ...local, status: 'finished' })).toBe(false);
    expect(isWorthRestoring({ ...remote, status: 'finished' })).toBe(true);
  });
});
