import { hasRoom } from './hosting';
import { readStorage, removeStorage, writeStorage } from './storage';
import { readTabStorage, removeTabStorage, writeTabStorage } from './tabstorage';
import type { GameState, Screen } from './types';

/**
 * Remembers which game was on screen so a page reload (or the mobile browser
 * discarding the tab) drops the player back into the running game instead of
 * the home screen. Only the game id is stored — the state itself lives in
 * IndexedDB and the screen is re-derived from the loaded game's phase.
 */

const SESSION_KEY = 'categories-active-game';
/**
 * A finished phones-join game still on its scoreboard: the phones are waiting
 * there for "Play again". Per tab, unlike the running game: a reload keeps the
 * room, but opening the app the next day starts on Home.
 */
const ENDED_ROOM_KEY = 'categories-ended-room';

/** Screens that show a running game and are worth returning to after a reload. */
const GAME_SCREENS: readonly Screen[] = ['round', 'review', 'scoreboard'];

export function readActiveGameId(): string | null {
  const ended = readTabStorage(ENDED_ROOM_KEY);
  return typeof ended === 'string' ? ended : readStorage(SESSION_KEY);
}

/** A finished game played on this device alone has nothing to come back to. */
export function isWorthRestoring(game: GameState): boolean {
  return game.status !== 'finished' || hasRoom(game);
}

/** Called reactively from App.svelte on every screen/game change. */
export function persistActiveGame(screen: Screen, game: GameState | null): void {
  const shown = game !== null && GAME_SCREENS.includes(screen) ? game : null;
  const isOver = shown?.status === 'finished';
  if (shown !== null && !isOver) writeStorage(SESSION_KEY, shown.id);
  else removeStorage(SESSION_KEY);
  if (shown !== null && isOver && hasRoom(shown)) writeTabStorage(ENDED_ROOM_KEY, shown.id);
  else removeTabStorage(ENDED_ROOM_KEY);
}
