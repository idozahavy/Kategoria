import { webcrypto } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  addExtraRound,
  countsAsWin,
  createGame,
  currentResults,
  drawLetter,
  drawWeighted,
  foldWord,
  invalidReason,
  isFinished,
  isSameWord,
  letterRuleFailure,
  matchesLetter,
  newId,
  normalizeWord,
  plannedSettings,
  roundPoints,
  scoreRound,
  screenForGame,
  setAnswer,
  startNextRound,
  statsChanges,
  totalScores,
  winnerIds,
} from './game';
import { getPack } from './i18n';
import type { AnswerEntry, GameSettings, GameState, PlayerDef, RoundState } from './types';

function makeSettings(overrides: Partial<GameSettings> = {}): GameSettings {
  return {
    language: 'en',
    mode: 'classic',
    scoring: 'unique',
    validation: 'none',
    categories: [
      { id: 'animal', nameKey: 'animal' },
      { id: 'food', nameKey: 'food' },
    ],
    roundCount: 2,
    timerSeconds: null,
    ...overrides,
  };
}

function makePlayers(count: number): PlayerDef[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `p${String(i + 1)}`,
    name: `Player ${String(i + 1)}`,
    colorIndex: i + 1,
  }));
}

function answer(playerId: string, categoryId: string, word: string): AnswerEntry {
  return { playerId, categoryId, word, status: 'pending', points: 0 };
}

function makeRound(
  index: number,
  answers: AnswerEntry[],
  overrides: Partial<RoundState> = {},
): RoundState {
  return {
    index,
    letter: 'A',
    categoryIds: ['animal', 'food'],
    answers,
    phase: 'entry',
    activePlayerId: null,
    ...overrides,
  };
}

describe('normalizeWord', () => {
  it('trims and lowercases', () => {
    expect(normalizeWord('  Dog ')).toBe('dog');
    expect(normalizeWord('ÉCLAIR')).toBe('éclair');
  });

  it('ignores the device locale (a Turkish phone lowercases I to a dotless ı)', () => {
    const spy = vi.spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (
      this: string,
    ) {
      return this.replace(/I/g, 'ı').toLowerCase();
    });
    try {
      expect(normalizeWord('Iguana')).toBe('iguana');
      expect(matchesLetter('iguana', 'I')).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('matchesLetter', () => {
  it('is case- and whitespace-insensitive', () => {
    expect(matchesLetter(' Apple', 'a')).toBe(true);
    expect(matchesLetter('apple', 'A')).toBe(true);
    expect(matchesLetter('banana', 'A')).toBe(false);
  });
});

describe('newId', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('produces unique UUID-shaped ids', () => {
    const a = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(newId()).not.toBe(a);
  });

  it('builds a valid v4 UUID by hand when randomUUID is missing (plain-HTTP LAN play)', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => webcrypto.getRandomValues(bytes),
    });
    const a = newId();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(newId()).not.toBe(a);
  });
});

describe('startNextRound', () => {
  it('starts round 0 with all categories in classic mode', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    const round = startNextRound(state);
    expect(round).not.toBeNull();
    expect(round?.index).toBe(0);
    expect(round?.categoryIds).toEqual(['animal', 'food']);
    expect(getPack('en').letters).toContain(round?.letter);
    expect(state.usedLetters).toContain(round?.letter);
  });

  it('uses exactly one of the selected categories per round in single mode', () => {
    const state = createGame(makeSettings({ mode: 'single', roundCount: 3 }), makePlayers(2));
    const first = startNextRound(state);
    expect(first?.categoryIds).toHaveLength(1);
    expect(['animal', 'food']).toContain(first?.categoryIds[0]);
    if (first) first.phase = 'done';
    const second = startNextRound(state);
    expect(second?.categoryIds).toHaveLength(1);
    expect(['animal', 'food']).toContain(second?.categoryIds[0]);
  });

  it('still draws a letter once every letter of the pack has been used', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    state.usedLetters = [...getPack('en').letters];
    const round = startNextRound(state);
    expect(getPack('en').letters).toContain(round?.letter);
  });

  it('leaves the active player empty when the game has no players yet', () => {
    const state = createGame(makeSettings(), []);
    const round = startNextRound(state);
    expect(round?.activePlayerId).toBeNull();
  });

  it('refuses while the current round is unfinished (double-tap guard)', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    startNextRound(state);
    expect(startNextRound(state)).toBeNull();
    expect(state.rounds).toHaveLength(1);
  });

  it('stops at roundCount unless the game is endless', () => {
    const state = createGame(makeSettings({ roundCount: 1 }), makePlayers(2));
    const round = startNextRound(state);
    if (round) round.phase = 'done';
    expect(startNextRound(state)).toBeNull();

    const endless = createGame(makeSettings({ roundCount: 1, isEndless: true }), makePlayers(2));
    const r1 = startNextRound(endless);
    if (r1) r1.phase = 'done';
    expect(startNextRound(endless)).not.toBeNull();
  });
});

describe('drawWeighted', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns undefined for an empty pool', () => {
    const empty: string[] = [];
    expect(drawWeighted(empty, () => 0)).toBeUndefined();
  });

  it('halves the chance of an item used once (weight 1/(1+uses))', () => {
    const uses = (item: string): number => (item === 'a' ? 1 : 0);
    // Weights: a=0.5, b=1, total=1.5 — rolls up to 0.5 land on 'a', the rest on 'b'.
    vi.spyOn(Math, 'random').mockReturnValue(0.3); // roll 0.45
    expect(drawWeighted(['a', 'b'], uses)).toBe('a');
    vi.spyOn(Math, 'random').mockReturnValue(0.4); // roll 0.6
    expect(drawWeighted(['a', 'b'], uses)).toBe('b');
  });

  it('still allows a repeat — used items keep a positive weight', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(drawWeighted(['a', 'b'], () => 5)).toBe('a');
  });
});

describe('setAnswer', () => {
  it('adds a trimmed answer and ignores empty new ones', () => {
    const round = makeRound(0, []);
    setAnswer(round, 'p1', 'animal', '  ant ');
    expect(round.answers).toEqual([answer('p1', 'animal', 'ant')]);
    setAnswer(round, 'p2', 'animal', '   ');
    expect(round.answers).toHaveLength(1);
  });

  it('resets status and points when an answer is replaced', () => {
    const round = makeRound(0, [{ ...answer('p1', 'animal', 'ant'), status: 'valid', points: 10 }]);
    setAnswer(round, 'p1', 'animal', 'ape');
    expect(round.answers[0]).toEqual(answer('p1', 'animal', 'ape'));
  });
});

describe('scoreRound', () => {
  function scored(state: GameState, round: RoundState): Map<string, number> {
    scoreRound(state, round);
    return new Map(round.answers.map((a) => [`${a.playerId}:${a.categoryId}`, a.points]));
  }

  it('unique scoring: unique 10, shared 5, invalid/empty 0', () => {
    const state = createGame(makeSettings(), makePlayers(3));
    const round = makeRound(0, [
      answer('p1', 'animal', 'Ant'),
      answer('p2', 'animal', ' ant '),
      answer('p3', 'animal', 'ape'),
      { ...answer('p1', 'food', 'apple'), status: 'invalid' },
      answer('p2', 'food', ''),
    ]);
    const points = scored(state, round);
    expect(points.get('p1:animal')).toBe(5); // same word as p2 after normalization
    expect(points.get('p2:animal')).toBe(5);
    expect(points.get('p3:animal')).toBe(10);
    expect(points.get('p1:food')).toBe(0);
    expect(points.get('p2:food')).toBe(0);
    expect(round.phase).toBe('done');
  });

  it('simple scoring: shared words still score full points', () => {
    const state = createGame(makeSettings({ scoring: 'simple' }), makePlayers(2));
    const round = makeRound(0, [answer('p1', 'animal', 'ant'), answer('p2', 'animal', 'ant')]);
    const points = scored(state, round);
    expect(points.get('p1:animal')).toBe(10);
    expect(points.get('p2:animal')).toBe(10);
  });

  it('speed scoring: each later rank loses a point, unranked share last place', () => {
    const state = createGame(makeSettings({ hasSpeedScoring: true }), makePlayers(3));
    const round = makeRound(
      0,
      [answer('p1', 'animal', 'ant'), answer('p2', 'animal', 'ape'), answer('p3', 'animal', 'asp')],
      { finishTimes: { p1: 1000, p2: 2000 } },
    );
    const points = scored(state, round);
    expect(points.get('p1:animal')).toBe(10); // rank 0
    expect(points.get('p2:animal')).toBe(9); // rank 1
    expect(points.get('p3:animal')).toBe(8); // no time — last rank (2)
  });

  it('speed scoring never drops a valid word below 1 point', () => {
    const players = makePlayers(6);
    const state = createGame(makeSettings({ hasSpeedScoring: true }), players);
    const finishTimes = Object.fromEntries(players.map((p, i) => [p.id, (i + 1) * 1000]));
    // Everyone wrote the same word: shared = 5 points before the speed deduction.
    const round = makeRound(
      0,
      players.map((p) => answer(p.id, 'animal', 'ant')),
      { finishTimes },
    );
    const points = scored(state, round);
    expect(points.get('p1:animal')).toBe(5);
    expect(points.get('p5:animal')).toBe(1); // 5 − 4
    expect(points.get('p6:animal')).toBe(1); // 5 − 5 floors at 1
  });
});

describe('totalScores', () => {
  it('sums points per player across rounds', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    state.rounds = [
      makeRound(0, [{ ...answer('p1', 'animal', 'ant'), points: 10 }], { phase: 'done' }),
      makeRound(1, [{ ...answer('p1', 'food', 'apple'), points: 5 }], { phase: 'done' }),
    ];
    const totals = totalScores(state);
    expect(totals.get('p1')).toBe(15);
    expect(totals.get('p2')).toBe(0);
  });
});

describe('isFinished / screenForGame', () => {
  it('finishes when all configured rounds are done, never when endless', () => {
    const state = createGame(makeSettings({ roundCount: 1 }), makePlayers(1));
    state.rounds = [makeRound(0, [], { phase: 'done' })];
    expect(isFinished(state)).toBe(true);
    expect(screenForGame(state)).toBe('scoreboard');

    state.settings.isEndless = true;
    expect(isFinished(state)).toBe(false);
    expect(screenForGame(state)).toBe('review');
  });

  it('reopens on the round screen while entry is in progress', () => {
    const state = createGame(makeSettings(), makePlayers(1));
    state.rounds = [makeRound(0, [])];
    expect(screenForGame(state)).toBe('round');
  });
});

describe('scoreRound edge cases', () => {
  it('an invalid duplicate does not make the valid word count as shared', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    const round = makeRound(0, [
      answer('p1', 'animal', 'Ant'),
      { ...answer('p2', 'animal', 'ant'), status: 'invalid' },
    ]);
    scoreRound(state, round);
    expect(round.answers[0]?.status).toBe('valid');
    expect(round.answers[0]?.points).toBe(10);
    expect(round.answers[1]?.points).toBe(0);
  });

  it('duplicate detection ignores case and surrounding whitespace', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    const round = makeRound(0, [answer('p1', 'animal', 'ANT'), answer('p2', 'animal', '  ant ')]);
    scoreRound(state, round);
    expect(round.answers.map((a) => a.status)).toEqual(['shared', 'shared']);
  });

  it('marks the round done even when nobody answered', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    const round = makeRound(0, []);
    scoreRound(state, round);
    expect(round.phase).toBe('done');
  });
});

describe('matchesLetter in non-Latin scripts', () => {
  it('matches Hebrew and Cyrillic first letters', () => {
    expect(matchesLetter('כלב', 'כ')).toBe(true);
    expect(matchesLetter('כלב', 'ל')).toBe(false);
    expect(matchesLetter('Собака', 'с')).toBe(true);
  });
});

describe('totalScores', () => {
  it('lists every player, including ones with no answers yet', () => {
    const state = createGame(makeSettings(), makePlayers(3));
    const scored = { ...answer('p1', 'animal', 'ant'), points: 10 };
    const round = makeRound(0, [scored], { phase: 'done' });
    state.rounds.push(round);
    const totals = totalScores(state);
    expect([...totals.entries()]).toEqual([
      ['p1', 10],
      ['p2', 0],
      ['p3', 0],
    ]);
  });
});

describe('accent-insensitive letters', () => {
  it('folds accents and marks so accented first letters match the plain round letter', () => {
    expect(matchesLetter('éléphant', 'E')).toBe(true);
    expect(matchesLetter('Écureuil', 'e')).toBe(true);
    expect(matchesLetter('águila', 'A')).toBe(true);
    expect(matchesLetter('ёж', 'Е')).toBe(true);
    expect(matchesLetter('éléphant', 'A')).toBe(false);
  });

  it('reads every Arabic alef form as the plain alef', () => {
    expect(matchesLetter('أسد', 'ا')).toBe(true);
    expect(matchesLetter('إبريق', 'ا')).toBe(true);
    expect(matchesLetter('آذار', 'ا')).toBe(true);
    expect(matchesLetter('ٱبن', 'ا')).toBe(true);
    expect(matchesLetter('بطة', 'ا')).toBe(false);
  });

  it('strips Hebrew niqqud', () => {
    expect(foldWord('כֶּלֶב')).toBe('כלב');
  });

  it('spells out the œ and æ ligatures', () => {
    expect(matchesLetter('œuf', 'O')).toBe(true);
    expect(matchesLetter('Œillet', 'o')).toBe(true);
    expect(matchesLetter('æsir', 'A')).toBe(true);
    expect(matchesLetter('œuf', 'E')).toBe(false);
    expect(isSameWord('œuf', 'Oeuf')).toBe(true);
  });

  it('reads Arabic ة as ه and ى as ي', () => {
    expect(isSameWord('بطة', 'بطه')).toBe(true);
    expect(isSameWord('أفعى', 'افعي')).toBe(true);
    expect(isSameWord('بطة', 'بطل')).toBe(false);
  });

  it('keeps й and ñ apart from И and N as round letters, but not as spelling', () => {
    expect(matchesLetter('йогурт', 'И')).toBe(false);
    expect(matchesLetter('Йога', 'и')).toBe(false);
    expect(matchesLetter('ñandú', 'N')).toBe(false);
    // The same letter typed as a base letter plus a combining mark.
    expect(matchesLetter('йогурт'.normalize('NFD'), 'И')).toBe(false);
    expect(matchesLetter('йогурт', 'Й')).toBe(true);
    expect(matchesLetter('игра', 'Й')).toBe(false);
    expect(matchesLetter('игра', 'И')).toBe(true);
    expect(matchesLetter('naranja', 'N')).toBe(true);
    // Past the first letter it is still just spelling.
    expect(isSameWord('чай', 'чаи')).toBe(true);
    expect(isSameWord('piña', 'pina')).toBe(true);
  });
});

describe('isSameWord', () => {
  it('treats accent, case, spacing and hyphen variants as one word', () => {
    expect(isSameWord('crème', 'Creme')).toBe(true);
    expect(isSameWord('ice cream', 'ice-cream')).toBe(true);
    expect(isSameWord('cat', 'cap')).toBe(false);
  });

  it('ignores a leading Hebrew or Arabic definite article', () => {
    expect(isSameWord('הכלב', 'כלב')).toBe(true);
    expect(isSameWord('ההודו', 'הודו')).toBe(true);
    expect(isSameWord('الأسد', 'أسد')).toBe(true);
    // Too short to carry an article: "הר" is not "ה" + "ר".
    expect(isSameWord('הר', 'ר')).toBe(false);
  });

  it('scores article and accent variants as a shared word', () => {
    const state = createGame(makeSettings(), makePlayers(2));
    const round = makeRound(0, [answer('p1', 'food', 'crème'), answer('p2', 'food', 'Creme')]);
    scoreRound(state, round);
    expect(round.answers.map((a) => a.status)).toEqual(['shared', 'shared']);
  });
});

describe('speed scoring rank', () => {
  it('a fast empty or all-wrong sheet earns no rank and costs nobody a point', () => {
    const state = createGame(makeSettings({ hasSpeedScoring: true }), makePlayers(3));
    const round = makeRound(
      0,
      [
        { ...answer('p1', 'animal', 'zebra'), status: 'invalid' },
        answer('p2', 'animal', 'ant'),
        answer('p3', 'animal', 'ape'),
      ],
      { finishTimes: { p1: 100, p2: 2000, p3: 3000 } },
    );
    scoreRound(state, round);
    const points = new Map(round.answers.map((a) => [a.playerId, a.points]));
    expect(points.get('p1')).toBe(0);
    expect(points.get('p2')).toBe(10); // fastest valid sheet
    expect(points.get('p3')).toBe(9);
  });

  /** Points per player when everyone wrote their own valid word. */
  function speedPoints(
    timerSeconds: number | null,
    finishTimes: Record<string, number>,
  ): (number | undefined)[] {
    const words = ['ant', 'ape', 'asp', 'auk'];
    const state = createGame(makeSettings({ hasSpeedScoring: true, timerSeconds }), makePlayers(4));
    const round = makeRound(
      0,
      state.players.map((p, i) => answer(p.id, 'animal', words[i] ?? '')),
      { finishTimes },
    );
    scoreRound(state, round);
    return round.answers.map((a) => a.points);
  }

  it('players who all ran out the clock share a rank, whatever the milliseconds say', () => {
    expect(speedPoints(60, { p1: 30_000, p2: 60_012, p3: 60_340, p4: 61_005 })).toEqual([
      10, 9, 9, 9,
    ]);
  });

  it('a tie does not hide the players who were faster than the next one', () => {
    expect(speedPoints(null, { p1: 1000, p2: 1000, p3: 2000 })).toEqual([10, 10, 8, 7]);
  });

  it('without a timer nothing is capped', () => {
    expect(speedPoints(null, { p1: 60_000, p2: 60_012, p3: 90_000, p4: 90_001 })).toEqual([
      10, 9, 8, 7,
    ]);
  });
});

describe('drawLetter', () => {
  it('never repeats a letter in a classic game until every letter came up', () => {
    const state = createGame(makeSettings(), makePlayers(1));
    const letters = getPack('en').letters;
    const drawn = new Set<string>();
    for (let i = 0; i < letters.length; i++) {
      const l = drawLetter(state);
      state.usedLetters.push(l);
      drawn.add(l);
    }
    expect(drawn.size).toBe(letters.length);
    // Alphabet exhausted: a draw still works (weighted repeat).
    expect(letters).toContain(drawLetter(state));
  });
});

describe('winners', () => {
  function withTotals(scores: number[]): GameState {
    const state = createGame(makeSettings(), makePlayers(scores.length));
    const round = makeRound(
      0,
      scores.map((s, i) => ({ ...answer(`p${String(i + 1)}`, 'animal', 'ant'), points: s })),
      { phase: 'done' },
    );
    state.rounds.push(round);
    return state;
  }

  it('nobody wins a 0-0 game', () => {
    const state = withTotals([0, 0]);
    expect(winnerIds(state)).toEqual([]);
    expect(countsAsWin(state, 'p1')).toBe(false);
  });

  it('ties share the win', () => {
    expect(winnerIds(withTotals([10, 10, 5]))).toEqual(['p1', 'p2']);
  });

  it('a solo game never counts as a leaderboard win', () => {
    const state = withTotals([30]);
    expect(winnerIds(state)).toEqual(['p1']);
    expect(countsAsWin(state, 'p1')).toBe(false);
  });

  it('roundPoints sums one round per player', () => {
    const state = withTotals([10, 5]);
    const round = state.rounds[0];
    if (!round) throw new Error('round missing');
    expect([...roundPoints(state, round).entries()]).toEqual([
      ['p1', 10],
      ['p2', 5],
    ]);
  });
});

describe('statsChanges', () => {
  function withRounds(rounds: number[][]): GameState {
    const state = createGame(makeSettings(), makePlayers(rounds[0]?.length ?? 0));
    rounds.forEach((scores, index) => {
      state.rounds.push(
        makeRound(
          index,
          scores.map((s, i) => ({ ...answer(`p${String(i + 1)}`, 'animal', 'ant'), points: s })),
          { phase: 'done' },
        ),
      );
    });
    return state;
  }

  it('the first end adds a whole game per human player', () => {
    const state = withRounds([[10, 5]]);
    expect(statsChanges(state)).toEqual([
      { playerId: 'p1', games: 1, wins: 1, points: 10 },
      { playerId: 'p2', games: 1, wins: 0, points: 5 },
    ]);
  });

  it('bots never touch the leaderboard', () => {
    const state = withRounds([[10, 5]]);
    const bot = state.players[1];
    if (!bot) throw new Error('player missing');
    bot.isBot = true;
    expect(statsChanges(state).map((c) => c.playerId)).toEqual(['p1']);
  });

  it('a revived game that flips the winner moves the win, not the game count', () => {
    const state = withRounds([[10, 5]]);
    state.recordedResults = currentResults(state);
    state.rounds.push(
      makeRound(1, [
        { ...answer('p1', 'animal', 'ant'), points: 0 },
        { ...answer('p2', 'animal', 'ape'), points: 10 },
      ]),
    );
    const last = state.rounds[1];
    if (!last) throw new Error('round missing');
    last.phase = 'done';
    expect(statsChanges(state)).toEqual([
      { playerId: 'p1', games: 0, wins: -1, points: 0 },
      { playerId: 'p2', games: 0, wins: 1, points: 10 },
    ]);
  });

  it('ending again with nothing new changes nothing', () => {
    const state = withRounds([[10, 5]]);
    state.recordedResults = currentResults(state);
    expect(statsChanges(state)).toEqual([]);
  });

  it('a legacy save that already counted, without a baseline, is left alone', () => {
    const state = withRounds([[10, 5]]);
    state.hasRecordedStats = true;
    expect(statsChanges(state)).toEqual([]);
  });

  it('a second tab ending the same game measures from what the first one recorded', () => {
    const state = withRounds([[10, 5]]);
    expect(statsChanges(state, { recordedResults: currentResults(state) })).toEqual([]);
    const other = [
      { playerId: 'p1', points: 4, won: false },
      { playerId: 'p2', points: 5, won: true },
    ];
    expect(statsChanges(state, { recordedResults: other })).toEqual([
      { playerId: 'p1', games: 0, wins: 1, points: 6 },
      { playerId: 'p2', games: 0, wins: -1, points: 0 },
    ]);
  });
});

describe('one more round', () => {
  /** A game whose first `played` rounds are scored. */
  function played(settings: Partial<GameSettings>, rounds: number): GameState {
    const state = createGame(makeSettings(settings), makePlayers(2));
    for (let i = 0; i < rounds; i++) state.rounds.push(makeRound(i, [], { phase: 'done' }));
    state.status = 'finished';
    return state;
  }

  it('plays exactly one more, then the game is over again', () => {
    const state = played({ roundCount: 3 }, 3);
    const extra = addExtraRound(state);
    expect(state.status).toBe('playing');
    expect(state.settings.roundCount).toBe(4);
    if (!extra) throw new Error('round missing');
    expect(isFinished(state)).toBe(false);
    extra.phase = 'done';
    expect(isFinished(state)).toBe(true);
  });

  it('a game ended early gets one round, not all the ones it skipped', () => {
    const state = played({ roundCount: 5 }, 2);
    addExtraRound(state);
    expect(state.settings.roundCount).toBe(3);
    expect(plannedSettings(state.settings).roundCount).toBe(5);
  });

  it('the next game starts with the planned number, however many extras were played', () => {
    const state = played({ roundCount: 3 }, 3);
    for (let i = 0; i < 3; i++) {
      const extra = addExtraRound(state);
      if (extra) extra.phase = 'done';
    }
    expect(state.settings.roundCount).toBe(6);
    const next = plannedSettings(state.settings);
    expect(next).toEqual(makeSettings({ roundCount: 3 }));
    expect(state.settings.roundCount).toBe(6); // the finished game keeps its own count
  });

  it('settings without a planned count (old saves) are passed on as they are', () => {
    expect(plannedSettings(makeSettings({ roundCount: 7 })).roundCount).toBe(7);
  });

  it('an endless game just goes on', () => {
    const state = played({ roundCount: 3, isEndless: true }, 5);
    expect(addExtraRound(state)?.index).toBe(5);
    expect(state.settings).toEqual(makeSettings({ roundCount: 3, isEndless: true }));
  });
});

describe('invalidReason', () => {
  it('names the letter rule a word broke', () => {
    expect(invalidReason('B', 'B')).toBe('short');
    expect(invalidReason('Bob', 'K')).toBe('letter');
  });

  it('a word that passes the letter rules was voted out', () => {
    expect(invalidReason('Kxqzt', 'K')).toBe('vote');
    expect(letterRuleFailure('Kate', 'K')).toBeNull();
  });
});
