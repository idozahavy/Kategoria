import { get } from 'svelte/store';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { saveGame } from './db';
import { createGame } from './game';
import { game, hasSaveProblem, updateGame } from './stores';
import type { GameState } from './types';

// IndexedDB is the boundary: the store must persist, but never wait for it.
vi.mock('./db', () => ({ saveGame: vi.fn(() => Promise.resolve()) }));

function makeGame(): GameState {
  return createGame(
    {
      language: 'en',
      mode: 'classic',
      scoring: 'unique',
      validation: 'none',
      categories: [{ id: 'animal', nameKey: 'animal' }],
      roundCount: 2,
      timerSeconds: null,
    },
    [{ id: 'p1', name: 'Ada', colorIndex: 1 }],
  );
}

beforeEach(() => {
  vi.mocked(saveGame).mockClear();
  game.set(null);
});

describe('updateGame', () => {
  it('applies the mutation and publishes a fresh object so derived state re-runs (regression ed9abc7)', () => {
    const original = makeGame();
    game.set(original);

    updateGame((g) => {
      g.usedLetters.push('B');
    });

    const after = get(game);
    expect(after).not.toBeNull();
    expect(after).not.toBe(original);
    expect(after?.usedLetters).toEqual(['B']);
    expect(after?.id).toBe(original.id);
  });

  it('persists the mutated state exactly once per update', () => {
    game.set(makeGame());
    updateGame((g) => {
      g.status = 'finished';
    });
    expect(saveGame).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveGame).mock.calls[0]?.[0]).toMatchObject({ status: 'finished' });
  });

  it('does nothing when no game is running', () => {
    const mutate = vi.fn();
    updateGame(mutate);
    expect(mutate).not.toHaveBeenCalled();
    expect(saveGame).not.toHaveBeenCalled();
    expect(get(game)).toBeNull();
  });
});

describe('hasSaveProblem', () => {
  it('turns on when a save fails and off again with the next one that works', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    game.set(makeGame());
    expect(get(hasSaveProblem)).toBe(false);

    vi.mocked(saveGame).mockRejectedValueOnce(new Error('quota'));
    updateGame((g) => {
      g.usedLetters.push('B');
    });
    await vi.waitFor(() => {
      expect(get(hasSaveProblem)).toBe(true);
    });
    expect(get(game)?.usedLetters).toEqual(['B']); // the game itself goes on
    expect(logged).toHaveBeenCalledTimes(1);

    updateGame((g) => {
      g.usedLetters.push('C');
    });
    await vi.waitFor(() => {
      expect(get(hasSaveProblem)).toBe(false);
    });
    logged.mockRestore();
  });
});
