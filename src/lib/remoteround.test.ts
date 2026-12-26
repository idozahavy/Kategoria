import { beforeEach, describe, expect, it } from 'vitest';

import { createGame, setAnswer, startNextRound } from './game';
import {
  applyDrafts,
  checkStopWait,
  isEveryoneHereDone,
  isForCurrentRound,
  type PhoneStatus,
  startStopWait,
  STOP_GRACE_MS,
  STOP_HARD_MAX_MS,
  STOP_MAX_MS,
} from './remoteround';
import type { GameState, RoundState } from './types';

const PLAYERS = ['ida', 'ido', 'noa'];

function phones(change: Partial<PhoneStatus> = {}): PhoneStatus {
  return {
    playerIds: PLAYERS,
    submittedIds: [],
    connectedIds: PLAYERS,
    presentIds: PLAYERS,
    ...change,
  };
}

describe('isEveryoneHereDone', () => {
  it('waits for a phone that dropped a moment ago, such as one that is reloading', () => {
    const blinked = phones({
      submittedIds: ['ida', 'ido'],
      connectedIds: ['ida', 'ido'],
      presentIds: PLAYERS,
    });
    expect(isEveryoneHereDone(blinked)).toBe(false);
  });

  it('stops waiting once that phone has been away too long', () => {
    const gone = phones({
      submittedIds: ['ida', 'ido'],
      connectedIds: ['ida', 'ido'],
      presentIds: ['ida', 'ido'],
    });
    expect(isEveryoneHereDone(gone)).toBe(true);
  });

  it('keeps the round open right after a host reload, before any phone is back', () => {
    expect(isEveryoneHereDone(phones({ submittedIds: ['ida'], connectedIds: [] }))).toBe(false);
  });

  it('never ends a round nobody has sent words for, even with every phone gone', () => {
    expect(isEveryoneHereDone(phones({ connectedIds: [], presentIds: [] }))).toBe(false);
  });

  it('is done when everyone sent, connected or not', () => {
    const allIn = phones({ submittedIds: PLAYERS, connectedIds: [], presentIds: [] });
    expect(isEveryoneHereDone(allIn)).toBe(true);
  });
});

describe('checkStopWait', () => {
  const T0 = 1_000_000;

  /** Look every 250 ms as the round screen does; returns when the round closed. */
  function closesAfter(statusAt: (ms: number) => PhoneStatus, hasSeenPhone = true): number {
    let wait = startStopWait(T0, hasSeenPhone);
    for (let ms = 250; ms <= 60_000; ms += 250) {
      const check = checkStopWait(wait, statusAt(ms), T0 + ms);
      wait = check.wait;
      if (check.isOver) return ms;
    }
    return Infinity;
  }

  it('gives connected phones the short grace', () => {
    expect(closesAfter(() => phones())).toBe(STOP_GRACE_MS);
  });

  it('waits longer for an unsent phone that is reconnecting, then gives up', () => {
    const missing = phones({ submittedIds: ['ida', 'ido'], connectedIds: ['ida', 'ido'] });
    expect(closesAfter(() => missing)).toBe(STOP_MAX_MS);
  });

  it('gives a phone that comes back the whole grace to send its words', () => {
    const backAt = 6000;
    const closedAt = closesAfter((ms) =>
      phones({
        submittedIds: ['ida', 'ido'],
        connectedIds: ms < backAt ? ['ida', 'ido'] : PLAYERS,
      }),
    );
    expect(closedAt).toBeGreaterThanOrEqual(backAt + STOP_GRACE_MS - 250);
    expect(closedAt).toBeLessThan(STOP_MAX_MS);
  });

  it('after a host reload, the maximum runs from the first phone back', () => {
    // Everyone is out until 20 s, when Ida returns and sends; the others never do.
    const statusAt = (ms: number): PhoneStatus =>
      ms < 20_000
        ? phones({ connectedIds: [] })
        : phones({ connectedIds: ['ida'], submittedIds: ['ida'] });
    expect(closesAfter(statusAt, false)).toBe(20_000 + STOP_MAX_MS);
    // Without a reload the drafts are here, so nothing changes.
    expect(closesAfter(statusAt)).toBe(STOP_MAX_MS);
  });

  it('after a host reload, phones that all come back late still get the grace', () => {
    const closedAt = closesAfter(
      (ms) => phones({ connectedIds: ms < 25_000 ? [] : PLAYERS }),
      false,
    );
    expect(closedAt).toBe(25_000 - 250 + STOP_GRACE_MS);
  });

  it('never waits past the hard maximum, whether no phone returns or one does very late', () => {
    expect(closesAfter(() => phones({ connectedIds: [] }), false)).toBe(STOP_HARD_MAX_MS);
    const lateOne = (ms: number): PhoneStatus =>
      phones({ connectedIds: ms < 35_000 ? [] : ['ida'] });
    expect(closesAfter(lateOne, false)).toBe(STOP_HARD_MAX_MS);
  });

  it('does not wait for a phone that is gone for good, or one that already sent', () => {
    const goneForGood = phones({ connectedIds: ['ida', 'ido'], presentIds: ['ida', 'ido'] });
    expect(closesAfter(() => goneForGood)).toBe(STOP_GRACE_MS);
    const sentThenLeft = phones({ submittedIds: ['noa'], connectedIds: ['ida', 'ido'] });
    expect(closesAfter(() => sentThenLeft)).toBe(STOP_GRACE_MS);
  });

  it('closes after the grace when there is no room at all', () => {
    expect(closesAfter(() => phones({ connectedIds: [], presentIds: [] }))).toBe(STOP_GRACE_MS);
  });
});

function remoteGame(): { game: GameState; round: RoundState } {
  const game = createGame(
    {
      language: 'en',
      mode: 'classic',
      scoring: 'unique',
      validation: 'none',
      categories: [
        { id: 'animal', nameKey: 'animal' },
        { id: 'food', nameKey: 'food' },
      ],
      roundCount: 2,
      timerSeconds: 60,
      isRemote: true,
      roomCode: 'ABCD',
    },
    PLAYERS.map((id, i) => ({ id, name: id, colorIndex: i + 1 })),
  );
  const round = startNextRound(game);
  if (!round) throw new Error('no round');
  return { game, round };
}

describe('isForCurrentRound', () => {
  let game: GameState;
  let round: RoundState;
  beforeEach(() => {
    ({ game, round } = remoteGame());
  });

  it('refuses the last game’s words in the same round of a rematch', () => {
    expect(isForCurrentRound({ gameId: 'last-game', roundIndex: 0 }, game)).toBe(false);
    expect(isForCurrentRound({ gameId: game.id, roundIndex: 0 }, game)).toBe(true);
  });

  it('accepts a phone on an older build, which names no game', () => {
    expect(isForCurrentRound({ roundIndex: 0 }, game)).toBe(true);
    expect(isForCurrentRound({ gameId: null, roundIndex: 0 }, game)).toBe(true);
  });

  it('refuses another round, and a round that already closed', () => {
    expect(isForCurrentRound({ gameId: game.id, roundIndex: 1 }, game)).toBe(false);
    round.phase = 'review';
    expect(isForCurrentRound({ gameId: game.id, roundIndex: 0 }, game)).toBe(false);
  });
});

describe('applyDrafts', () => {
  function wordsOf(round: RoundState, playerId: string): Record<string, string> {
    return Object.fromEntries(
      round.answers.filter((a) => a.playerId === playerId).map((a) => [a.categoryId, a.word]),
    );
  }

  it('plays the typed words of a phone whose own never arrived, still to be checked', () => {
    const { round } = remoteGame();
    applyDrafts(round, new Map([['noa', { animal: ' Ant ', food: '' }]]));
    expect(wordsOf(round, 'noa')).toEqual({ animal: 'Ant' });
    expect(round.answers[0]?.status).toBe('pending');
    expect(round.submittedIds ?? []).not.toContain('noa');
  });

  it('leaves what a player sent alone', () => {
    const { round } = remoteGame();
    setAnswer(round, 'ida', 'animal', 'Ape');
    round.submittedIds = ['ida'];
    applyDrafts(round, new Map([['ida', { animal: 'Asp', food: 'Apple' }]]));
    expect(wordsOf(round, 'ida')).toEqual({ animal: 'Ape' });
  });

  it('takes only the round’s own categories', () => {
    const { round } = remoteGame();
    applyDrafts(round, new Map([['noa', { animal: 'Ant', made_up: 'Anything' }]]));
    expect(wordsOf(round, 'noa')).toEqual({ animal: 'Ant' });
  });
});
