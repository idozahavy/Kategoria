import { describe, expect, it } from 'vitest';

import { createGame, scoreRound, setAnswer, startNextRound } from './game';
import type { GameState, RoundState } from './types';
import { settleWord, undecidedWords } from './wordreview';

function reviewing(): { game: GameState; round: RoundState } {
  const game = createGame(
    {
      language: 'en',
      mode: 'classic',
      scoring: 'unique',
      validation: 'vote',
      categories: [{ id: 'animal', nameKey: 'animal' }],
      roundCount: 1,
      timerSeconds: null,
    },
    ['ida', 'ido', 'noa'].map((id, i) => ({ id, name: id, colorIndex: i + 1 })),
  );
  const round = startNextRound(game);
  if (!round) throw new Error('no round');
  setAnswer(round, 'ida', 'animal', 'Zorb');
  setAnswer(round, 'ido', 'animal', 'zorb');
  setAnswer(round, 'noa', 'animal', 'Zimb');
  round.phase = 'review';
  return { game, round };
}

const undecided = (round: RoundState): string[] => undecidedWords(round).map((a) => a.playerId);

describe('settleWord', () => {
  it('stores an accepted word, so a reload mid-vote does not ask about it again', () => {
    const { round } = reviewing();
    expect(undecided(round)).toEqual(['ida', 'ido', 'noa']);
    settleWord(round, ['ida', 'ido'], 'animal', true);
    expect(undecided(round)).toEqual(['noa']);
  });

  it('stores a rejected word for everyone who wrote it', () => {
    const { round } = reviewing();
    settleWord(round, ['ida', 'ido'], 'animal', false);
    expect(undecided(round)).toEqual(['noa']);
    expect(round.answers.map((a) => a.status)).toEqual(['invalid', 'invalid', 'pending']);
  });

  it('leaves scoring to decide between unique and shared', () => {
    const { game, round } = reviewing();
    settleWord(round, ['ida', 'ido'], 'animal', true);
    settleWord(round, ['noa'], 'animal', true);
    scoreRound(game, round);
    expect(round.answers.map((a) => [a.status, a.points])).toEqual([
      ['shared', 5],
      ['shared', 5],
      ['valid', 10],
    ]);
  });
});

describe('undecidedWords', () => {
  it('skips blanks', () => {
    const { round } = reviewing();
    setAnswer(round, 'noa', 'animal', '');
    expect(undecided(round)).toEqual(['ida', 'ido']);
  });
});
