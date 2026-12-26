/**
 * What a phone does with a round: whether a round message is one it already
 * has words for, what to do with those words, and when to report them to the
 * host before they are sent.
 */

export type Words = Record<string, string>;

/** What tells one round from another. The game id is absent from old builds (null over the wire). */
export interface RoundKey {
  gameId?: string | null;
  letter: string;
  roundIndex: number;
}

/**
 * The same round of the same game. The index alone isn't enough: the next game
 * in the room starts at 0 again. When either side doesn't know the game, the
 * letter has to do.
 */
export function isSameRound(a: RoundKey, b: RoundKey): boolean {
  if (typeof a.gameId === 'string' && typeof b.gameId === 'string' && a.gameId !== b.gameId) {
    return false;
  }
  return a.letter === b.letter && a.roundIndex === b.roundIndex;
}

/** The game id to put on an outgoing message: left out when the host sent none. */
export function gameIdOf(round: RoundKey): { gameId?: string } {
  return typeof round.gameId === 'string' ? { gameId: round.gameId } : {};
}

export function hasWords(words: Words): boolean {
  return Object.values(words).some((word) => word.trim() !== '');
}

export interface HeldWords {
  answers: Words;
  /** What went to the host once the player was done; null while still typing. */
  sent: Words | null;
}

/**
 * - 'resend': the words were sent before, but the host may have missed them.
 * - 'send': no time left, so whatever is typed goes out now.
 * - 'draft': still typing; the host has to hear about the words typed so far.
 * - 'type': nothing typed yet.
 */
export type RoundAction = 'resend' | 'send' | 'draft' | 'type';

/**
 * A round message arrived, new or replayed after a reconnect. `held` is what
 * this phone already has for that very round, in memory or saved, if anything.
 */
export function takeUpRound(
  seconds: number | null,
  held: HeldWords | null,
): HeldWords & { action: RoundAction } {
  const answers = held?.answers ?? {};
  if (held !== null && held.sent !== null) return { answers, sent: held.sent, action: 'resend' };
  if (seconds !== null && seconds <= 0) return { answers, sent: null, action: 'send' };
  return { answers, sent: null, action: hasWords(answers) ? 'draft' : 'type' };
}

/** Typed words reach the host at most this often. */
export const DRAFT_INTERVAL_MS = 2000;

export interface DraftSender {
  /** Something was typed: report it now, or once the interval since the last report is over. */
  schedule(): void;
  /** Report now, whatever the interval says. */
  sendNow(): void;
  /** Drop a report still waiting (the words were sent, the round is over, the link is gone). */
  cancel(): void;
}

/** Throttles draft reports; `send` reads the words as they are when it runs. */
export function createDraftSender(send: () => void): DraftSender {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastSentAt = 0;
  const cancel = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const sendNow = (): void => {
    cancel();
    lastSentAt = Date.now();
    send();
  };
  return {
    schedule: () => {
      if (timer !== null) return;
      const wait = Math.min(lastSentAt + DRAFT_INTERVAL_MS - Date.now(), DRAFT_INTERVAL_MS);
      if (wait <= 0) sendNow();
      else timer = setTimeout(sendNow, wait);
    },
    sendNow,
    cancel,
  };
}
