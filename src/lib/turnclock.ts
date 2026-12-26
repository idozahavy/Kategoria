import { loadGame, saveGame } from './db';
import type { GameState, RoundState } from './types';

/**
 * The turn's clock is the wall clock (`turnStartedAt`), so a page reload
 * neither stops nor restarts it. Leaving the round on purpose does stop it:
 * the save is stamped on the way out, and Continue moves the start by the time
 * the game was put aside.
 */

/** The current round while its words are still being typed and its clock runs. */
function tickingRound(state: GameState): (RoundState & { turnStartedAt: number }) | null {
  const round = state.rounds[state.currentRound];
  if (round?.phase !== 'entry' || round.turnStartedAt === undefined) return null;
  return round as RoundState & { turnStartedAt: number };
}

/**
 * The round screen was left mid-turn: stamp the save, whose `updatedAt`
 * otherwise only says when a word last changed. Only when the save is still
 * the very state this screen showed. A game that was deleted, ended or played
 * on in another tab meanwhile must not come back.
 */
export async function markPutAside(state: GameState): Promise<void> {
  if (tickingRound(state) === null) return;
  try {
    const saved = await loadGame(state.id);
    if (saved?.updatedAt !== state.updatedAt) return;
    await saveGame(saved);
  } catch (error) {
    console.error('Stamping the game that was put aside failed', error);
  }
}

/** Continue a game that was put aside: its turn goes on with the time it had left. */
export function resumeTurnClock(state: GameState, now: number): void {
  const round = tickingRound(state);
  if (round === null) return;
  const asideMs = Math.max(0, now - state.updatedAt);
  round.turnStartedAt = Math.min(round.turnStartedAt + asideMs, now);
}

/**
 * Pick another timer while a turn runs. The new limit counts from now: against
 * the time already played, a shorter one could end the turn on the spot.
 */
export function changeTimer(state: GameState, seconds: number | null, now: number): void {
  if (state.settings.timerSeconds === seconds) return;
  state.settings.timerSeconds = seconds;
  const round = tickingRound(state);
  if (round !== null) round.turnStartedAt = now;
}
