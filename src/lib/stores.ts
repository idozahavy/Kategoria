import { writable } from 'svelte/store';

import { saveGame } from './db';
import type { GameSettings, GameState, PlayerDef, Screen } from './types';

export const screen = writable<Screen>('home');

export const game = writable<GameState | null>(null);

/**
 * A finished game's setup, handed to NewGame by "Change setup" so the wizard
 * opens prefilled. NewGame reads it once on creation and clears it.
 */
export const setupTemplate = writable<{ settings: GameSettings; players: PlayerDef[] } | null>(
  null,
);

/** true = the last save of the running game failed, so a reload would lose progress. */
export const hasSaveProblem = writable(false);

/** Save a game in the background; a failure shows up in `hasSaveProblem`. */
export function persistGame(state: GameState): void {
  saveGame(state).then(
    () => {
      hasSaveProblem.set(false);
    },
    (error: unknown) => {
      console.error('Saving the game failed', error);
      hasSaveProblem.set(true);
    },
  );
}

/**
 * Update the running game and persist it to IndexedDB (fire-and-forget).
 * Returns a deep clone so every `$derived` chain re-evaluates — in-place
 * mutation would be memoized away by same-reference equality.
 */
export function updateGame(mutate: (g: GameState) => void): void {
  game.update((g) => {
    if (!g) return g;
    mutate(g);
    // Invariant: saveGame's synchronous prefix (setting `updatedAt`) runs before
    // the structuredClone below — nothing else. saveGame's IndexedDB write itself
    // is async and intentionally not awaited here.
    persistGame(g);
    return structuredClone(g);
  });
}
