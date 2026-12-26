import type { AnswerEntry, RoundState } from './types';

/**
 * Which words of a round still need a decision. Decisions are stored on the
 * answers as they fall, so a reload in the middle of the vote asks only about
 * the words that are left; `scoreRound` settles 'valid' or 'shared' at the end.
 */

/** Words nobody has decided on yet, neither a check nor the group. */
export function undecidedWords(round: RoundState): AnswerEntry[] {
  return round.answers.filter((a) => a.status === 'pending' && a.word !== '');
}

/** One decision settles the word for everyone who wrote it. */
export function settleWord(
  round: RoundState,
  playerIds: readonly string[],
  categoryId: string,
  isAccepted: boolean,
): void {
  for (const entry of round.answers) {
    if (entry.categoryId !== categoryId || !playerIds.includes(entry.playerId)) continue;
    entry.status = isAccepted ? 'valid' : 'invalid';
  }
}
