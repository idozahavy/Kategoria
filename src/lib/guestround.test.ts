import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createDraftSender,
  DRAFT_INTERVAL_MS,
  gameIdOf,
  hasWords,
  isSameRound,
  takeUpRound,
} from './guestround';

describe('isSameRound', () => {
  const round = { gameId: 'g-1', letter: 'B', roundIndex: 0 };

  it('tells the first round of a rematch from the first round of the last game', () => {
    expect(isSameRound(round, { ...round })).toBe(true);
    expect(isSameRound(round, { ...round, gameId: 'g-2' })).toBe(false);
    expect(isSameRound(round, { ...round, letter: 'C' })).toBe(false);
    expect(isSameRound(round, { ...round, roundIndex: 1 })).toBe(false);
  });

  it('goes by letter and index when either side names no game (old build, or null on the wire)', () => {
    expect(isSameRound(round, { letter: 'B', roundIndex: 0 })).toBe(true);
    expect(isSameRound({ ...round, gameId: null }, round)).toBe(true);
    expect(isSameRound({ ...round, gameId: null }, { letter: 'C', roundIndex: 0 })).toBe(false);
  });

  it('puts the game id on outgoing messages only when the host sent one', () => {
    expect(gameIdOf(round)).toEqual({ gameId: 'g-1' });
    expect(gameIdOf({ ...round, gameId: null })).toStrictEqual({});
    expect(gameIdOf({ letter: 'B', roundIndex: 0 })).toStrictEqual({});
  });
});

describe('takeUpRound', () => {
  const typed = { answers: { animal: 'bear' }, sent: null };

  it('starts a round this phone has nothing for with an empty sheet', () => {
    expect(takeUpRound(60, null)).toEqual({ answers: {}, sent: null, action: 'type' });
    expect(takeUpRound(null, null).action).toBe('type');
  });

  it('keeps words typed before a drop, and tells the host about them', () => {
    expect(takeUpRound(20, typed)).toEqual({ ...typed, action: 'draft' });
    expect(takeUpRound(20, { answers: { animal: '  ' }, sent: null }).action).toBe('type');
  });

  it('sends what is typed at once when no time is left; no timer is not "no time"', () => {
    expect(takeUpRound(0, typed)).toEqual({ ...typed, action: 'send' });
    expect(takeUpRound(0, null).action).toBe('send');
    expect(takeUpRound(null, typed).action).toBe('draft');
  });

  it('resends words that were already sent instead of reopening the sheet', () => {
    const sent = { animal: 'bear' };
    expect(takeUpRound(20, { answers: sent, sent })).toEqual({
      answers: sent,
      sent,
      action: 'resend',
    });
    // An empty sheet that was sent is sent too.
    expect(takeUpRound(0, { answers: {}, sent: {} }).action).toBe('resend');
  });

  it('counts only real words', () => {
    expect(hasWords({})).toBe(false);
    expect(hasWords({ animal: '', food: ' ' })).toBe(false);
    expect(hasWords({ animal: '', food: 'bun' })).toBe(true);
  });
});

describe('createDraftSender', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T18:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the first letter at once, then at most every 2 s with the last one never lost', () => {
    const send = vi.fn();
    const drafts = createDraftSender(send);
    drafts.schedule();
    expect(send).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 10; i++) {
      vi.advanceTimersByTime(100);
      drafts.schedule();
    }
    expect(send).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(DRAFT_INTERVAL_MS - 1000);
    expect(send).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000); // nothing typed since
    expect(send).toHaveBeenCalledTimes(2);
    drafts.schedule();
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('drops a waiting report once the words are sent', () => {
    const send = vi.fn();
    const drafts = createDraftSender(send);
    drafts.schedule();
    drafts.schedule();
    drafts.cancel();
    vi.advanceTimersByTime(60_000);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sendNow replaces a waiting report instead of adding one', () => {
    const send = vi.fn();
    const drafts = createDraftSender(send);
    drafts.schedule();
    drafts.schedule();
    drafts.sendNow();
    vi.advanceTimersByTime(60_000);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('never waits longer than the interval, even when the clock was set back', () => {
    const send = vi.fn();
    const drafts = createDraftSender(send);
    drafts.schedule();
    vi.setSystemTime(Date.now() - 3_600_000);
    drafts.schedule();
    vi.advanceTimersByTime(DRAFT_INTERVAL_MS);
    expect(send).toHaveBeenCalledTimes(2);
  });
});
