import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadGame, saveGame } from './db';
import { createGame, startNextRound } from './game';
import { changeTimer, markPutAside, resumeTurnClock } from './turnclock';
import type { GameState, RoundState } from './types';

vi.mock('./db', () => ({
  loadGame: vi.fn(() => Promise.resolve(undefined)),
  saveGame: vi.fn(() => Promise.resolve()),
}));

const STARTED_AT = 1_000_000;
const LEFT_AT = STARTED_AT + 20_000;
const HOUR = 3_600_000;

/** A turn under way: started at STARTED_AT, last saved at LEFT_AT. */
function midTurn(): { game: GameState; round: RoundState } {
  const game = createGame(
    {
      language: 'en',
      mode: 'classic',
      scoring: 'unique',
      validation: 'none',
      categories: [{ id: 'animal', nameKey: 'animal' }],
      roundCount: 2,
      timerSeconds: 60,
    },
    [{ id: 'p1', name: 'Ada', colorIndex: 1 }],
  );
  const round = startNextRound(game);
  if (!round) throw new Error('no round');
  round.turnStartedAt = STARTED_AT;
  game.updatedAt = LEFT_AT;
  return { game, round };
}

beforeEach(() => {
  vi.mocked(loadGame).mockReset();
  vi.mocked(saveGame).mockReset().mockResolvedValue();
});

describe('resumeTurnClock', () => {
  it('goes on with the time the turn had left when it was put aside', () => {
    const { game, round } = midTurn();
    const now = LEFT_AT + HOUR;
    resumeTurnClock(game, now);
    expect(now - (round.turnStartedAt ?? 0)).toBe(20_000);
  });

  it('never starts a turn in the future', () => {
    const { game, round } = midTurn();
    game.updatedAt = STARTED_AT - 5000;
    resumeTurnClock(game, STARTED_AT + 1000);
    expect(round.turnStartedAt).toBe(STARTED_AT + 1000);
    // A device clock that was set back in between must not add playing time.
    game.updatedAt = STARTED_AT + HOUR;
    resumeTurnClock(game, STARTED_AT + 1000);
    expect(round.turnStartedAt).toBe(STARTED_AT + 1000);
  });

  it('leaves a turn that has not started, and a closed round, alone', () => {
    const { game, round } = midTurn();
    delete round.turnStartedAt;
    resumeTurnClock(game, LEFT_AT + HOUR);
    expect(round.turnStartedAt).toBeUndefined();

    round.turnStartedAt = STARTED_AT;
    round.phase = 'review';
    resumeTurnClock(game, LEFT_AT + HOUR);
    expect(round.turnStartedAt).toBe(STARTED_AT);
  });
});

describe('markPutAside', () => {
  it('stamps the save when the round is left mid-turn', async () => {
    const { game } = midTurn();
    vi.mocked(loadGame).mockResolvedValue(structuredClone(game));
    await markPutAside(game);
    expect(saveGame).toHaveBeenCalledTimes(1);
    expect(vi.mocked(saveGame).mock.calls[0]?.[0].id).toBe(game.id);
  });

  it('does not bring back a deleted game', async () => {
    const { game } = midTurn();
    vi.mocked(loadGame).mockResolvedValue(undefined);
    await markPutAside(game);
    expect(saveGame).not.toHaveBeenCalled();
  });

  it('does not overwrite a game another tab ended or played on', async () => {
    const { game } = midTurn();
    vi.mocked(loadGame).mockResolvedValue({
      ...structuredClone(game),
      status: 'finished',
      updatedAt: LEFT_AT + 1,
    });
    await markPutAside(game);
    expect(saveGame).not.toHaveBeenCalled();
  });

  it('has nothing to stamp once the round closed', async () => {
    const { game, round } = midTurn();
    round.phase = 'review';
    await markPutAside(game);
    expect(loadGame).not.toHaveBeenCalled();
    expect(saveGame).not.toHaveBeenCalled();
  });

  it('survives a storage that fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(loadGame).mockRejectedValue(new Error('no storage'));
    await expect(markPutAside(midTurn().game)).resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });
});

describe('changeTimer', () => {
  it('counts the new limit from now, so a shorter one cannot end the turn at once', () => {
    const { game, round } = midTurn();
    game.settings.timerSeconds = 180;
    const now = STARTED_AT + 90_000;
    changeTimer(game, 60, now);
    expect(game.settings.timerSeconds).toBe(60);
    expect(round.turnStartedAt).toBe(now);
  });

  it('gives no fresh turn for tapping the timer already set', () => {
    const { game, round } = midTurn();
    changeTimer(game, 60, STARTED_AT + 30_000);
    expect(round.turnStartedAt).toBe(STARTED_AT);
  });

  it('does not start a clock that is still waiting for the reveal', () => {
    const { game, round } = midTurn();
    delete round.turnStartedAt;
    changeTimer(game, 120, STARTED_AT);
    expect(game.settings.timerSeconds).toBe(120);
    expect(round.turnStartedAt).toBeUndefined();
  });
});
