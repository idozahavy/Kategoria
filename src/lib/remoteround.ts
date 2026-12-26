import { setAnswer } from './game';
import type { GameState, RoundState } from './types';

/**
 * When a phones-join round may end, and what becomes of words a phone typed
 * but never sent. Pure rules: the round screen owns the timers and the room.
 */

/** How long a round that is ending waits for the phones' last words. */
export const STOP_GRACE_MS = 3000;
/** The longest it waits for a phone that is gone but expected back. */
export const STOP_MAX_MS = 15_000;

/** Who is where, as far as the round is concerned. */
export interface PhoneStatus {
  playerIds: readonly string[];
  submittedIds: readonly string[];
  /** Connected this instant. */
  connectedIds: readonly string[];
  /** Connected, or gone so briefly that they should be back (HostRoom.presentIds). */
  presentIds: readonly string[];
}

function unsentHereIds(phones: PhoneStatus): string[] {
  return phones.playerIds.filter(
    (id) => !phones.submittedIds.includes(id) && phones.presentIds.includes(id),
  );
}

/**
 * Every player who is here has sent their words: a phone that went away for
 * good (locked, out of battery, closed) no longer holds up the round, one that
 * only reloads or changes networks still does. Never true before the first
 * words are in, or a room whose phones all left would end its own round.
 */
export function isEveryoneHereDone(phones: PhoneStatus): boolean {
  return phones.submittedIds.length > 0 && unsentHereIds(phones).length === 0;
}

/** Someone's words are still out and their phone is reconnecting. */
function isMissingPhone(phones: PhoneStatus): boolean {
  return unsentHereIds(phones).some((id) => !phones.connectedIds.includes(id));
}

/** A round that is ending: the phones were told to send what they have. */
export interface StopWait {
  startedAt: number;
  /** The grace runs from here: a phone that comes back gets it in full. */
  graceFrom: number;
}

export function startStopWait(now: number): StopWait {
  return { startedAt: now, graceFrom: now };
}

/**
 * One look at the phones while the round is ending. It closes after the grace,
 * and later (up to STOP_MAX_MS) while a phone that still has words to send is
 * reconnecting.
 */
export function checkStopWait(
  wait: StopWait,
  phones: PhoneStatus,
  now: number,
): { wait: StopWait; isOver: boolean } {
  const next = isMissingPhone(phones) ? { ...wait, graceFrom: now } : wait;
  const isOver = now - next.graceFrom >= STOP_GRACE_MS || now - next.startedAt >= STOP_MAX_MS;
  return { wait: next, isOver };
}

/**
 * Do these words belong to the round being played? A phone back from a dropped
 * connection may still hold the words of an earlier round, or of the last game
 * in the same room. Phones on an older build don't say which game (the absent
 * field may arrive as null).
 */
export function isForCurrentRound(
  words: { gameId?: string | null; roundIndex: number },
  state: GameState,
): boolean {
  const round = state.rounds[state.currentRound];
  if (round?.phase !== 'entry' || round.index !== words.roundIndex) return false;
  return words.gameId === undefined || words.gameId === null || words.gameId === state.id;
}

/**
 * The round closes: players who never sent their words play with what their
 * phone last reported. Whoever did send keeps exactly what they sent.
 */
export function applyDrafts(
  round: RoundState,
  drafts: ReadonlyMap<string, Record<string, string>>,
): void {
  for (const [playerId, words] of drafts) {
    if (round.submittedIds?.includes(playerId) === true) continue;
    for (const categoryId of round.categoryIds) {
      const word = words[categoryId];
      if (word !== undefined && word.trim() !== '') setAnswer(round, playerId, categoryId, word);
    }
  }
}
